import { invoke } from "@tauri-apps/api/core";
import type {
  AppConfig,
  AppError,
  HashAlgorithm,
  ArchiveFormat,
  ArchiverInfo,
  BatchRenamePreviewItem,
  BatchRenameResult,
  BatchRenameRule,
  ClipboardEffect,
  ClipboardState,
  ConflictResolution,
  DirectoryListing,
  DriveInfo,
  FileEntry,
  FileHashResult,
  FolderSizeResult,
  PaneId,
  QuickAccessItem,
  SearchResponse,
  SortDir,
  SortField,
  TextPreview,
  TransferAction,
  TransferKind,
  TransferTaskProgress,
} from "../types/fs";

export function extractErrorMessage(err: unknown): string {
  if (!err) return "未知错误";
  if (typeof err === "string") return err;
  if (typeof err === "object") {
    const maybe = err as Partial<AppError> & { message?: unknown };
    if (typeof maybe.code === "string" && typeof maybe.message === "string") {
      return maybe.code === "AccessDenied"
        ? `拒绝访问：${maybe.message}`
        : maybe.message;
    }
    if (typeof maybe.message === "string") {
      return maybe.message;
    }
  }
  return String(err);
}

export function extractErrorCode(err: unknown): string | null {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

export const api = {
  listDirectory(args: {
    paneId: PaneId;
    tabId: string;
    path: string;
    requestId: number;
    sortField: SortField;
    sortDir: SortDir;
    showHidden: boolean;
  }): Promise<DirectoryListing> {
    return invoke<DirectoryListing>("list_directory", args);
  },

  cancelDirectoryLoad(args: { paneId: PaneId; tabId: string }): Promise<void> {
    return invoke<void>("cancel_directory_load", args);
  },

  sortEntries(args: {
    entries: FileEntry[];
    sortField: SortField;
    sortDir: SortDir;
  }): Promise<FileEntry[]> {
    return invoke<FileEntry[]>("sort_entries", args);
  },

  listDrives(): Promise<DriveInfo[]> {
    return invoke<DriveInfo[]>("list_drives");
  },

  getQuickAccess(): Promise<QuickAccessItem[]> {
    return invoke<QuickAccessItem[]>("get_quick_access");
  },

  watchDirectory(args: { tabId: string; path: string }): Promise<void> {
    return invoke<void>("watch_directory", args);
  },

  unwatchDirectory(args: { tabId: string }): Promise<void> {
    return invoke<void>("unwatch_directory", args);
  },

  createFolder(args: { parentPath: string; name: string }): Promise<FileEntry> {
    return invoke<FileEntry>("create_folder", args);
  },

  createFile(args: { parentPath: string; name: string }): Promise<FileEntry> {
    return invoke<FileEntry>("create_file", args);
  },

  renameEntry(args: { oldPath: string; newName: string }): Promise<FileEntry> {
    return invoke<FileEntry>("rename_entry", args);
  },

  trashEntries(args: { paths: string[] }): Promise<void> {
    return invoke<void>("trash_entries", args);
  },

  deleteEntriesPermanent(args: { paths: string[] }): Promise<void> {
    return invoke<void>("delete_entries_permanent", args);
  },

  readTextPreview(args: {
    path: string;
    maxBytes?: number;
  }): Promise<TextPreview> {
    return invoke<TextPreview>("read_text_preview", args);
  },

  clipboardSetFiles(args: {
    paths: string[];
    effect: ClipboardEffect;
  }): Promise<void> {
    return invoke<void>("clipboard_set_files", args);
  },

  clipboardGetFiles(): Promise<ClipboardState> {
    return invoke<ClipboardState>("clipboard_get_files");
  },

  enqueueTransfer(args: {
    sources: string[];
    destDir: string;
    kind: TransferKind;
  }): Promise<string> {
    return invoke<string>("enqueue_transfer", args);
  },

  transferAction(args: {
    taskId: string;
    action: TransferAction;
  }): Promise<void> {
    return invoke<void>("transfer_action", args);
  },

  transferResolveConflict(args: {
    taskId: string;
    resolution: ConflictResolution;
    applyAll: boolean;
  }): Promise<void> {
    return invoke<void>("transfer_resolve_conflict", args);
  },

  listTransfers(): Promise<TransferTaskProgress[]> {
    return invoke<TransferTaskProgress[]>("list_transfers");
  },

  clearFinishedTransfers(): Promise<void> {
    return invoke<void>("clear_finished_transfers");
  },

  searchFiles(args: {
    query: string;
    scopePath: string;
    requestId: number;
    maxResults?: number;
  }): Promise<SearchResponse> {
    return invoke<SearchResponse>("search_files", args);
  },

  cancelSearch(): Promise<void> {
    return invoke<void>("cancel_search");
  },

  openItem(args: { path: string }): Promise<void> {
    return invoke<void>("open_item", args);
  },

  showProperties(args: { path: string }): Promise<void> {
    return invoke<void>("show_properties", args);
  },

  revealInExplorer(args: { path: string }): Promise<void> {
    return invoke<void>("reveal_in_explorer", args);
  },

  openInTerminal(args: { dirPath: string }): Promise<void> {
    return invoke<void>("open_in_terminal", args);
  },

  openInVscode(args: { path: string }): Promise<void> {
    return invoke<void>("open_in_vscode", args);
  },

  startExternalDrag(args: { paths: string[] }): Promise<void> {
    return invoke<void>("start_external_drag", args);
  },

  detectArchivers(): Promise<ArchiverInfo[]> {
    return invoke<ArchiverInfo[]>("detect_archivers");
  },

  compressWithArchiver(args: {
    paths: string[];
    archivePath: string;
    format: ArchiveFormat;
  }): Promise<void> {
    return invoke<void>("compress_with_archiver", args);
  },

  extractWithArchiver(args: {
    archivePath: string;
    destDir: string;
    createSubfolder: boolean;
  }): Promise<void> {
    return invoke<void>("extract_with_archiver", args);
  },

  previewBatchRename(args: {
    paths: string[];
    rule: BatchRenameRule;
  }): Promise<BatchRenamePreviewItem[]> {
    return invoke<BatchRenamePreviewItem[]>("preview_batch_rename", args);
  },

  executeBatchRename(args: {
    items: BatchRenamePreviewItem[];
  }): Promise<BatchRenameResult> {
    return invoke<BatchRenameResult>("execute_batch_rename", args);
  },

  analyzeFolderSize(args: {
    path: string;
    requestId: number;
  }): Promise<FolderSizeResult> {
    return invoke<FolderSizeResult>("analyze_folder_size", args);
  },

  cancelFolderSize(): Promise<void> {
    return invoke<void>("cancel_folder_size");
  },

  loadConfig(): Promise<AppConfig> {
    return invoke<AppConfig>("load_config");
  },

  saveConfig(args: { config: AppConfig }): Promise<void> {
    return invoke<void>("save_config", args);
  },

  computeFileHash(args: {
    path: string;
    algorithm: HashAlgorithm;
  }): Promise<FileHashResult> {
    return invoke<FileHashResult>("compute_file_hash", args);
  },
  invalidateThumbnails(args?: { dirPath?: string | null }): Promise<number> {
    return invoke<number>("invalidate_thumbnails", {
      dirPath: args?.dirPath ?? null,
    });
  },
};
