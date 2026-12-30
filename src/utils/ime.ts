import type React from "react";

/**
 * Reliable Chinese/CJK IME composition detector.
 * Combines nativeEvent.isComposing, legacy keyCode === 229 (Chromium/WebView2),
 * and an explicit ref updated by onCompositionStart / onCompositionEnd.
 */
export function isImeComposing(
  e:
    | React.KeyboardEvent<HTMLElement>
    | KeyboardEvent
    | React.SyntheticEvent<HTMLElement>,
  composingRef?: React.RefObject<boolean>
): boolean {
  if (composingRef?.current) {
    return true;
  }
  const native =
    "nativeEvent" in e ? (e.nativeEvent as KeyboardEvent) : (e as KeyboardEvent);
  if (native && typeof native === "object") {
    if ("isComposing" in native && native.isComposing) {
      return true;
    }
    if ("keyCode" in native && native.keyCode === 229) {
      return true;
    }
    if ("key" in native && native.key === "Process") {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether the event target is an editable text input / textarea / select / contentEditable.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return target.isContentEditable;
}
