use std::collections::{HashMap, HashSet};
use std::fs;
use std::sync::atomic::{AtomicU64, Ordering};

use regex::{NoExpand, RegexBuilder};
use tauri::{AppHandle, Emitter};
use windows::core::PCWSTR;
use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVE_FILE_FLAGS};

use crate::error::{AppError, AppResult};
use crate::fs_engine::path_utils::{
    join_win_path, normalize_display_path, normalize_path_key, split_parent_and_name,
    to_win32_long_path, validate_windows_filename, wide_null,
};
use crate::models::{BatchRenamePreviewItem, BatchRenameResult, BatchRenameRule};

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

fn path_exists(long: &str) -> bool {
    fs::symlink_metadata(long).is_ok()
}

fn is_dir_path(path: &str) -> bool {
    let long = to_win32_long_path(path);
    fs::symlink_metadata(&long).map(|m| m.is_dir()).unwrap_or(false)
}

fn split_stem_and_ext(name: &str, is_dir: bool) -> (String, String) {
    if is_dir {
        return (name.to_string(), String::new());
    }
    match name.rfind('.') {
        Some(idx) if idx > 0 && idx < name.len() - 1 => {
            (name[..idx].to_string(), name[idx..].to_string())
        }
        _ => (name.to_string(), String::new()),
    }
}

fn format_number(value: i64, pad_width: usize) -> String {
    let width = pad_width.min(32);
    if value < 0 {
        format!("-{:0width$}", value.unsigned_abs(), width = width)
    } else {
        format!("{:0width$}", value as u64, width = width)
    }
}

fn apply_case_transform(input: &str, mode: &str) -> String {
    match mode {
        "lower" => input.to_lowercase(),
        "upper" => input.to_uppercase(),
        "title" => {
            let mut out = String::with_capacity(input.len());
            let mut new_word = true;
            for ch in input.chars() {
                if ch.is_alphanumeric() {
                    if new_word {
                        out.extend(ch.to_uppercase());
                        new_word = false;
                    } else {
                        out.extend(ch.to_lowercase());
                    }
                } else {
                    new_word = true;
                    out.push(ch);
                }
            }
            out
        }
        _ => input.to_string(),
    }
}

fn build_new_name(
    original_name: &str,
    is_dir: bool,
    index: usize,
    rule: &BatchRenameRule,
) -> AppResult<String> {
    let (stem, ext) = split_stem_and_ext(original_name, is_dir);
    let num_str = format_number(
        rule.start_number.saturating_add((index as i64).saturating_mul(rule.step)),
        rule.pad_width,
    );

    let mut candidate = if !rule.template.trim().is_empty() {
        let tmpl = rule
            .template
            .replace("{name}", &stem)
            .replace("{ext}", &ext)
            .replace("{n}", &num_str);
        if !is_dir && !rule.template.contains("{ext}") {
            format!("{tmpl}{ext}")
        } else {
            tmpl
        }
    } else {
        let operate_on = if rule.include_extension || is_dir {
            original_name.to_string()
        } else {
            stem.clone()
        };
        let replaced = if rule.find.is_empty() {
            operate_on
        } else if rule.use_regex {
            let re = RegexBuilder::new(&rule.find)
                .case_insensitive(!rule.case_sensitive)
                .build()
                .map_err(|e| AppError::invalid_name(format!("正则表达式无效：{e}")))?;
            let rep = rule.replace.replace("{n}", &num_str);
            re.replace_all(&operate_on, rep.as_str()).into_owned()
        } else if rule.case_sensitive {
            let rep = rule.replace.replace("{n}", &num_str);
            operate_on.replace(&rule.find, &rep)
        } else {
            let pattern = regex::escape(&rule.find);
            let re = RegexBuilder::new(&pattern)
                .case_insensitive(true)
                .build()
                .map_err(|e| AppError::invalid_name(format!("查找模式无效：{e}")))?;
            let rep = rule.replace.replace("{n}", &num_str);
            re.replace_all(&operate_on, NoExpand(rep.as_str()))
                .into_owned()
        };

        if !rule.include_extension && !is_dir {
            format!("{replaced}{ext}")
        } else {
            replaced
        }
    };

    candidate = apply_case_transform(&candidate, &rule.case_transform);
    Ok(candidate)
}

struct RawPlan {
    original_path: String,
    original_name: String,
    parent: String,
    new_name: String,
}

fn evaluate_candidates(candidates: &[(String, String)]) -> Vec<BatchRenamePreviewItem> {
    let mut infos: Vec<(RawPlan, Option<String>)> = Vec::with_capacity(candidates.len());

    for (raw_path, new_name) in candidates {
        let clean = normalize_display_path(raw_path);
        let (parent, original_name) = split_parent_and_name(&clean);
        let mut conflict: Option<String> = None;

        if clean.is_empty() || parent.is_empty() || original_name.is_empty() {
            conflict = Some("无效路径或不允许重命名磁盘根目录".to_string());
        }

        if conflict.is_none() {
            if let Err(e) = validate_windows_filename(new_name) {
                conflict = Some(e.message);
            }
        }

        if conflict.is_none() && !path_exists(&to_win32_long_path(&clean)) {
            conflict = Some("源文件或文件夹不存在".to_string());
        }

        infos.push((
            RawPlan {
                original_path: clean,
                original_name,
                parent,
                new_name: new_name.clone(),
            },
            conflict,
        ));
    }

    let mut target_counts: HashMap<String, usize> = HashMap::new();
    for (plan, conflict) in &infos {
        if conflict.is_some() || plan.new_name == plan.original_name {
            continue;
        }
        let key = normalize_path_key(&join_win_path(&plan.parent, &plan.new_name));
        *target_counts.entry(key).or_insert(0) += 1;
    }

    let mut vacating_sources: HashSet<String> = HashSet::new();
    for (plan, conflict) in &infos {
        if conflict.is_some() || plan.new_name == plan.original_name {
            continue;
        }
        let dst_key = normalize_path_key(&join_win_path(&plan.parent, &plan.new_name));
        if target_counts.get(&dst_key).copied() == Some(1) {
            vacating_sources.insert(normalize_path_key(&plan.original_path));
        }
    }

    let mut out = Vec::with_capacity(infos.len());
    for (plan, mut conflict) in infos {
        let target_full = join_win_path(&plan.parent, &plan.new_name);
        let target_key = normalize_path_key(&target_full);
        let source_key = normalize_path_key(&plan.original_path);
        let changed = plan.new_name != plan.original_name;

        if conflict.is_none() && changed {
            if target_counts.get(&target_key).copied().unwrap_or(0) > 1 {
                conflict = Some("多个项目重命名为相同的目标名称".to_string());
            } else if target_key != source_key
                && path_exists(&to_win32_long_path(&target_full))
                && !vacating_sources.contains(&target_key)
            {
                conflict = Some("目标位置已存在同名文件或文件夹".to_string());
            }
        }

        let safe_changed = changed && conflict.is_none();
        out.push(BatchRenamePreviewItem {
            original_path: plan.original_path,
            original_name: plan.original_name,
            new_name: plan.new_name,
            conflict,
            changed: safe_changed,
        });
    }

    out
}

pub fn compute_previews(
    paths: &[String],
    rule: &BatchRenameRule,
) -> AppResult<Vec<BatchRenamePreviewItem>> {
    if rule.use_regex && !rule.find.is_empty() {
        RegexBuilder::new(&rule.find)
            .case_insensitive(!rule.case_sensitive)
            .build()
            .map_err(|e| AppError::invalid_name(format!("正则表达式无效：{e}")))?;
    }

    let mut candidates: Vec<(String, String)> = Vec::with_capacity(paths.len());
    for (idx, raw) in paths.iter().enumerate() {
        let clean = normalize_display_path(raw);
        let (_, name) = split_parent_and_name(&clean);
        let is_dir = !name.is_empty() && is_dir_path(&clean);
        let new_name = if name.is_empty() {
            name.clone()
        } else {
            build_new_name(&name, is_dir, idx, rule)?
        };
        candidates.push((clean, new_name));
    }

    Ok(evaluate_candidates(&candidates))
}

pub fn move_no_replace_pub(from_long: &str, to_long: &str) -> AppResult<()> {
    move_no_replace(from_long, to_long)
}

fn move_no_replace(from_long: &str, to_long: &str) -> AppResult<()> {
    let from_w = wide_null(from_long);
    let to_w = wide_null(to_long);
    unsafe {
        MoveFileExW(
            PCWSTR(from_w.as_ptr()),
            PCWSTR(to_w.as_ptr()),
            MOVE_FILE_FLAGS(0),
        )
        .map_err(|e| AppError::from_windows(e, Some(from_long)))
    }
}

struct MovePlan {
    src_long: String,
    temp_long: String,
    dst_long: String,
    original_display: String,
    parent_display: String,
}

fn execute_two_phase(plans: &[MovePlan]) -> Vec<String> {
    execute_two_phase_inner(plans, None)
}

/// Two-phase rename with safe two-pass rollback.
/// `fail_at_phase2` (test-only fault injection) fails Phase 2 at the given index.
fn execute_two_phase_inner(
    plans: &[MovePlan],
    fail_at_phase2: Option<usize>,
) -> Vec<String> {
    execute_two_phase_with(plans, fail_at_phase2, |from, to| {
        move_no_replace(from, to)
    })
}

fn execute_two_phase_with<F>(
    plans: &[MovePlan],
    fail_at_phase2: Option<usize>,
    mover: F,
) -> Vec<String>
where
    F: Fn(&str, &str) -> AppResult<()>,
{
    let mut errors: Vec<String> = Vec::new();
    let mut phase1_done: Vec<usize> = Vec::with_capacity(plans.len());

    let rollback_phase1 = |done: &[usize], errors: &mut Vec<String>| {
        for &done_idx in done.iter().rev() {
            let p = &plans[done_idx];
            if path_exists(&p.temp_long) {
                if let Err(re) = mover(&p.temp_long, &p.src_long) {
                    errors.push(format!(
                        "回滚临时文件失败（{} -> {}，文件暂存于 {}）：{}",
                        p.temp_long, p.original_display, p.temp_long, re.message
                    ));
                }
            }
        }
    };

    for (idx, plan) in plans.iter().enumerate() {
        if let Err(e) = mover(&plan.src_long, &plan.temp_long) {
            errors.push(format!("{}：{}", plan.original_display, e.message));
            rollback_phase1(&phase1_done, &mut errors);
            return errors;
        }
        phase1_done.push(idx);
    }

    let mut phase2_done: Vec<usize> = Vec::with_capacity(plans.len());
    for (idx, plan) in plans.iter().enumerate() {
        let injected = fail_at_phase2 == Some(idx);
        let step_res = if injected {
            Err(AppError::io("模拟第阶段2提交失败"))
        } else {
            mover(&plan.temp_long, &plan.dst_long)
        };
        if let Err(e) = step_res {
            errors.push(format!("{}：{}", plan.original_display, e.message));

            // Rollback Pass 1: move every committed item BACK to its own private
            // temporary name first. This frees every `dst` occupied by phase-2
            // commits and restores ownership of all `temp` names.
            for &done_idx in phase2_done.iter().rev() {
                let p = &plans[done_idx];
                if path_exists(&p.dst_long) {
                    if let Err(re) = mover(&p.dst_long, &p.temp_long) {
                        errors.push(format!(
                            "回滚暂存已提交项目失败（{} -> {}）：{}",
                            p.original_display, p.temp_long, re.message
                        ));
                    }
                }
            }

            // Rollback Pass 2: now no internal item occupies any original `src` or
            // `dst` path (for items that returned to temp). Restore all originals
            // uniformly without swap/cycle collisions.
            for &rem_idx in phase1_done.iter().rev() {
                let p = &plans[rem_idx];
                if path_exists(&p.temp_long) {
                    if let Err(re) = mover(&p.temp_long, &p.src_long) {
                        errors.push(format!(
                            "回滚原路径失败（{}，已保留临时文件 {}，请手动恢复）：{}",
                            p.original_display, p.temp_long, re.message
                        ));
                    }
                } else if path_exists(&p.dst_long) {
                    // Fallback if Pass 1 failed for this item.
                    errors.push(format!(
                        "注意：{} 仍暂存于目标位置 {}，未覆盖外部文件",
                        p.original_display, p.dst_long
                    ));
                }
            }
            return errors;
        }
        phase2_done.push(idx);
    }

    errors
}

fn build_plans_with_temps(previews: &[BatchRenamePreviewItem]) -> Vec<MovePlan> {
    let mut plans = Vec::new();
    for item in previews {
        if !item.changed || item.conflict.is_some() {
            continue;
        }
        let (parent, _) = split_parent_and_name(&item.original_path);
        if parent.is_empty() {
            continue;
        }
        let dst_display = join_win_path(&parent, &item.new_name);
        let mut temp_long = String::new();
        for _ in 0..128 {
            let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let cand_name = format!(".plm-{}-{}.tmp", std::process::id(), seq);
            let cand_long = to_win32_long_path(&join_win_path(&parent, &cand_name));
            if !path_exists(&cand_long) {
                temp_long = cand_long;
                break;
            }
        }
        if temp_long.is_empty() {
            continue;
        }
        plans.push(MovePlan {
            src_long: to_win32_long_path(&item.original_path),
            temp_long,
            dst_long: to_win32_long_path(&dst_display),
            original_display: item.original_path.clone(),
            parent_display: parent,
        });
    }
    plans
}

#[tauri::command]
pub async fn preview_batch_rename(
    paths: Vec<String>,
    rule: BatchRenameRule,
) -> AppResult<Vec<BatchRenamePreviewItem>> {
    tokio::task::spawn_blocking(move || compute_previews(&paths, &rule))
        .await
        .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[tauri::command]
pub async fn execute_batch_rename(
    app: AppHandle,
    items: Vec<BatchRenamePreviewItem>,
) -> AppResult<BatchRenameResult> {
    tokio::task::spawn_blocking(move || {
        // Never trust client `changed`/`conflict` flags: recompute & re-validate server-side.
        let candidates: Vec<(String, String)> = items
            .into_iter()
            .map(|it| (it.original_path, it.new_name))
            .collect();
        let previews = evaluate_candidates(&candidates);
        let mut errors: Vec<String> = previews
            .iter()
            .filter_map(|it| {
                it.conflict
                    .as_ref()
                    .map(|c| format!("{}：{}", it.original_path, c))
            })
            .collect();

        let mut plans = build_plans_with_temps(&previews);
        for pv in &previews {
            if pv.changed && pv.conflict.is_none() {
                let found = plans.iter().any(|p| {
                    normalize_path_key(&p.original_display)
                        == normalize_path_key(&pv.original_path)
                });
                if !found {
                    errors.push(format!("{}：无法分配临时文件名", pv.original_path));
                }
            }
        }

        let move_errors = if errors.is_empty() {
            execute_two_phase(&plans)
        } else {
            Vec::new()
        };
        errors.extend(move_errors);

        let succeeded = if errors.is_empty() { plans.len() } else { 0 };
        let mut parents: HashSet<String> = HashSet::new();
        for plan in plans.drain(..) {
            parents.insert(plan.parent_display);
        }
        for parent in parents {
            let _ = app.emit(
                "fs:dir-changed",
                serde_json::json!({ "path": parent, "watchId": 0 }),
            );
        }

        Ok(BatchRenameResult { succeeded, errors })
    })
    .await
    .map_err(|e| AppError::join_failed(&e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn default_rule() -> BatchRenameRule {
        BatchRenameRule {
            case_sensitive: true,
            ..Default::default()
        }
    }

    #[test]
    fn preview_find_replace_regex_template_and_case() {
        let temp = tempfile::tempdir().unwrap();
        let p1 = temp.path().join("photo_10.txt");
        let p2 = temp.path().join("photo_2.txt");
        fs::write(&p1, b"1").unwrap();
        fs::write(&p2, b"2").unwrap();
        let paths = vec![
            p1.to_string_lossy().to_string(),
            p2.to_string_lossy().to_string(),
        ];

        let mut rule = default_rule();
        rule.find = "photo".to_string();
        rule.replace = "img".to_string();
        let prev = compute_previews(&paths, &rule).unwrap();
        assert_eq!(prev[0].new_name, "img_10.txt");
        assert_eq!(prev[1].new_name, "img_2.txt");
        assert!(prev.iter().all(|p| p.changed && p.conflict.is_none()));

        rule.find = r"photo_(\d+)".to_string();
        rule.use_regex = true;
        rule.replace = "pic-$1".to_string();
        let prev_re = compute_previews(&paths, &rule).unwrap();
        assert_eq!(prev_re[0].new_name, "pic-10.txt");

        rule = default_rule();
        rule.template = "旅行_{n}_{name}".to_string();
        rule.start_number = 5;
        rule.step = 3;
        rule.pad_width = 3;
        let prev_t = compute_previews(&paths, &rule).unwrap();
        assert_eq!(prev_t[0].new_name, "旅行_005_photo_10.txt");
        assert_eq!(prev_t[1].new_name, "旅行_008_photo_2.txt");

        rule = default_rule();
        rule.case_transform = "upper".to_string();
        let prev_c = compute_previews(&paths, &rule).unwrap();
        assert_eq!(prev_c[0].new_name, "PHOTO_10.TXT");
        assert_eq!(prev_c[0].conflict, None);

        // Case-insensitive non-regex replacement with literal `$1` in replacement must not expand.
        rule = default_rule();
        rule.case_sensitive = false;
        rule.find = "PHOTO".to_string();
        rule.replace = "cost$1".to_string();
        let prev_dollar = compute_previews(&paths[..1], &rule).unwrap();
        assert_eq!(prev_dollar[0].new_name, "cost$1_10.txt");
    }

    #[test]
    fn detects_reserved_duplicate_and_existing_conflicts() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("a.txt"), b"a").unwrap();
        fs::write(temp.path().join("b.txt"), b"b").unwrap();
        let paths = vec![
            temp.path().join("a.txt").to_string_lossy().to_string(),
            temp.path().join("b.txt").to_string_lossy().to_string(),
        ];

        let mut rule = default_rule();
        rule.template = "same".to_string();
        let prev = compute_previews(&paths, &rule).unwrap();
        assert!(prev.iter().all(|p| p.conflict.is_some()));
        assert!(prev.iter().all(|p| !p.changed));

        rule = default_rule();
        rule.template = "CON".to_string();
        let prev_res = compute_previews(&paths, &rule).unwrap();
        assert!(prev_res[0].conflict.is_some());

        rule = default_rule();
        rule.find = "a".to_string();
        rule.replace = "b".to_string();
        let prev_exist = compute_previews(&paths[..1], &rule).unwrap();
        assert!(prev_exist[0].conflict.is_some());
    }

    #[test]
    fn two_phase_swap_and_cyclic_rename_preserve_contents() {
        let temp = tempfile::tempdir().unwrap();
        let pa = temp.path().join("a.txt");
        let pb = temp.path().join("b.txt");
        let pc = temp.path().join("c.txt");
        fs::write(&pa, b"content-A").unwrap();
        fs::write(&pb, b"content-B").unwrap();
        fs::write(&pc, b"content-C").unwrap();

        let candidates = vec![
            (pa.to_string_lossy().to_string(), "b.txt".to_string()),
            (pb.to_string_lossy().to_string(), "a.txt".to_string()),
        ];
        let prev = evaluate_candidates(&candidates);
        assert!(prev.iter().all(|p| p.changed && p.conflict.is_none()));
        let plans = build_plans_with_temps(&prev);
        let errs = execute_two_phase(&plans);
        assert!(errs.is_empty(), "swap failed: {errs:?}");
        assert_eq!(fs::read(&pa).unwrap(), b"content-B");
        assert_eq!(fs::read(&pb).unwrap(), b"content-A");

        let candidates3 = vec![
            (pa.to_string_lossy().to_string(), "c.txt".to_string()),
            (pb.to_string_lossy().to_string(), "a.txt".to_string()),
            (pc.to_string_lossy().to_string(), "b.txt".to_string()),
        ];
        let prev3 = evaluate_candidates(&candidates3);
        assert!(prev3.iter().all(|p| p.changed && p.conflict.is_none()));
        let plans3 = build_plans_with_temps(&prev3);
        let errs3 = execute_two_phase(&plans3);
        assert!(errs3.is_empty(), "cycle failed: {errs3:?}");
        // a(B) -> c, b(A) -> a, c(C) -> b
        assert_eq!(fs::read(&pc).unwrap(), b"content-B");
        assert_eq!(fs::read(&pa).unwrap(), b"content-A");
        assert_eq!(fs::read(&pb).unwrap(), b"content-C");

        let leftovers = fs::read_dir(temp.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with(".plm-"))
            .count();
        assert_eq!(leftovers, 0);
    }

    #[test]
    fn phase2_partial_failure_rolls_back_swaps_and_cycles_completely() {
        // Test A <-> B swap and a 4-item cycle A -> B -> C -> D -> A at every failure index.
        for cycle_len in [2usize, 4usize] {
            for fail_idx in 0..cycle_len {
                let temp = tempfile::tempdir().unwrap();
                let mut orig_contents = Vec::new();
                for i in 0..cycle_len {
                    let p = temp.path().join(format!("f{i}.txt"));
                    let content = format!("ORIGINAL-CONTENT-{i}");
                    fs::write(&p, &content).unwrap();
                    orig_contents.push(content);
                }

                // A(i) -> name of item (i+1)%len -> pure cyclic permutation.
                let candidates: Vec<(String, String)> = (0..cycle_len)
                    .map(|i| {
                        let src = temp.path().join(format!("f{i}.txt"));
                        let dst_name = format!("f{}.txt", (i + 1) % cycle_len);
                        (src.to_string_lossy().to_string(), dst_name)
                    })
                    .collect();
                let prev = evaluate_candidates(&candidates);
                assert!(prev.iter().all(|p| p.changed && p.conflict.is_none()));
                let plans = build_plans_with_temps(&prev);
                assert_eq!(plans.len(), cycle_len);

                let errs = execute_two_phase_inner(&plans, Some(fail_idx));
                assert!(!errs.is_empty(), "expected injected failure errors");

                // Every original file name must contain its exact original content.
                for i in 0..cycle_len {
                    let p = temp.path().join(format!("f{i}.txt"));
                    assert!(p.exists(), "original path f{i}.txt must exist after rollback");
                    assert_eq!(
                        fs::read_to_string(&p).unwrap(),
                        orig_contents[i],
                        "content mismatch at f{i}.txt for cycle_len={cycle_len} fail_idx={fail_idx}"
                    );
                }

                // Zero leftover .plm-* temp files.
                let leftovers = fs::read_dir(temp.path())
                    .unwrap()
                    .filter_map(|e| e.ok())
                    .filter(|e| e.file_name().to_string_lossy().starts_with(".plm-"))
                    .count();
                assert_eq!(leftovers, 0, "no temp files left behind");
            }
        }
    }

    #[test]
    fn phase1_partial_failure_rolls_back_cleanly() {
        let temp = tempfile::tempdir().unwrap();
        for i in 0..3 {
            fs::write(temp.path().join(format!("a{i}.txt")), format!("C{i}")).unwrap();
        }
        let candidates: Vec<(String, String)> = (0..3)
            .map(|i| {
                (
                    temp.path().join(format!("a{i}.txt")).to_string_lossy().to_string(),
                    format!("b{i}.txt"),
                )
            })
            .collect();
        let prev = evaluate_candidates(&candidates);
        let plans = build_plans_with_temps(&prev);
        let errs = execute_two_phase_with(&plans, None, |from, to| {
            // Fail phase-1 3rd move (from src to temp: dst ends with .tmp and src contains a2.txt)
            if from.ends_with("a2.txt") {
                Err(AppError::io("injected phase1 failure"))
            } else {
                move_no_replace(from, to)
            }
        });
        assert_eq!(errs.len(), 1, "{errs:?}");
        for i in 0..3 {
            assert_eq!(
                fs::read_to_string(temp.path().join(format!("a{i}.txt"))).unwrap(),
                format!("C{i}")
            );
            assert!(!temp.path().join(format!("b{i}.txt")).exists());
        }
    }
}
