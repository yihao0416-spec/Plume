export type PaneId = "left" | "right";
export type SortField = "name" | "size" | "modified" | "extension";
export type SortDir = "asc" | "desc";
export type ViewMode = "list" | "grid";
export type ListDensity = "compact" | "comfortable" | "spacious";
export type HashAlgorithm = "md5" | "sha256";
export type ThemeMode = "dark" | "light";
export type ClipboardEffect = "copy" | "move";
export type TransferKind = "copy" | "move";
export type TransferAction = "pause" | "resume" | "cancel";
export type ConflictResolution = "overwrite" | "skip" | "rename";
export type ArchiveFormat = "zip" | "7z";

export interface AppError {
  code: string;
  message: string;
}

export interface FileEntry {
  name: string;
  extension: string;
  size: number;
  modifiedMs: number;
  isDir: boolean;
  isHidden: boolean;
  isSystem: boolean;
  isSymlink: boolean;
  isReadonly: boolean;
}

export interface DirectoryListing {
  requestId: number;
  parentPath: string;
  entries: FileEntry[];
  totalCount: number;
  elapsedMs: number;
}

export interface DriveInfo {
  path: string;
  letter: string;
  label: string;
  driveType: string;
  totalBytes: number;
  freeBytes: number;
  offline: boolean;
  uncTarget: string | null;
}

export interface QuickAccessItem {
  id: string;
  name: string;
  path: string;
  icon: string;
}

export interface ClipboardState {
  paths: string[];
  effect: ClipboardEffect | "none" | string;
}

export interface ConflictInfo {
  taskId: string;
  sourcePath: string;
  targetPath: string;
  fileName: string;
  sourceSize: number;
  targetSize: number;
}

export interface TransferTaskProgress {
  taskId: string;
  kind: TransferKind | string;
  status:
    | "queued"
    | "running"
    | "paused"
    | "conflict"
    | "completed"
    | "cancelled"
    | "failed"
    | string;
  totalBytes: number;
  transferredBytes: number;
  totalFiles: number;
  completedFiles: number;
  speedBytesPerSec: number;
  currentFile: string;
  destDir: string;
  error: string | null;
  conflict: ConflictInfo | null;
}

export interface SearchResultItem {
  name: string;
  parentPath: string;
  fullPath: string;
  size: number;
  modifiedMs: number;
  isDir: boolean;
}

export interface SearchResponse {
  requestId: number;
  engine: "everything" | "fallback" | string;
  results: SearchResultItem[];
  elapsedMs: number;
  truncated: boolean;
}

export interface TextPreview {
  content: string;
  truncated: boolean;
  totalBytes: number;
  isBinary: boolean;
}

export type CaseTransform = "none" | "lower" | "upper" | "title";

export interface BatchRenameRule {
  find: string;
  replace: string;
  useRegex: boolean;
  caseSensitive: boolean;
  caseTransform: CaseTransform;
  template: string;
  startNumber: number;
  step: number;
  padWidth: number;
  includeExtension: boolean;
}

export interface BatchRenamePreviewItem {
  originalPath: string;
  originalName: string;
  newName: string;
  conflict: string | null;
  changed: boolean;
}

export interface BatchRenameResult {
  succeeded: number;
  errors: string[];
}

export interface FolderSizeItem {
  name: string;
  path: string;
  sizeBytes: number;
  fileCount: number;
  dirCount: number;
  isDir: boolean;
  percent: number;
}

export interface FolderSizeResult {
  requestId: number;
  rootPath: string;
  totalBytes: number;
  totalFiles: number;
  totalDirs: number;
  elapsedMs: number;
  items: FolderSizeItem[];
}

export interface FolderSizeProgressEvent {
  requestId: number;
  scannedBytes: number;
  scannedFiles: number;
  currentPath: string;
}

export interface ArchiverInfo {
  name: string;
  kind: string;
  exePath: string;
}

export interface ColumnWidths {
  name: number;
  modified: number;
  type: number;
  size: number;
}

export interface PinnedFolder {
  name: string;
  path: string;
}

export interface SavedTab {
  path: string;
}

export interface AppConfig {
  theme: ThemeMode;
  showHidden: boolean;
  showExtensions: boolean;
  dualPane: boolean;
  previewOpen: boolean;
  viewMode: ViewMode;
  thumbnailSize: number;
  columnWidths: ColumnWidths;
  sortField: SortField;
  sortDir: SortDir;
  pinnedFolders: PinnedFolder[];
  leftTabs: SavedTab[];
  leftActiveTab: number;
  rightTabs: SavedTab[];
  rightActiveTab: number;
  configVersion: number;
  sidebarWidth: number;
  previewWidth: number;
  dualPaneRatio: number;
  listDensity: ListDensity;
}

export interface FileHashResult {
  algorithm: HashAlgorithm | string;
  hex: string;
  fileSize: number;
  elapsedMs: number;
  path: string;
}

export interface ContextMenuState {
  x: number;
  y: number;
  paneId: PaneId;
  targetDir: string;
  targetEntry: FileEntry | null;
  selectedEntries: FileEntry[];
}

export interface ToastItem {
  id: string;
  kind: "info" | "success" | "warning" | "error";
  message: string;
}
