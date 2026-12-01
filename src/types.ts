export interface SnapshotDiff {
    start: number;
    end: number;
    newText: string;
}

export type SnapshotTrigger = 'save' | 'autosave' | 'idle' | 'deadline' | 'blur' | 'switch' | 'close' | 'review' | 'run' | 'debug' | 'task';
export type Checkpoint = 'save' | 'run' | 'debug' | 'task';
export interface EditVersion {
    trigger?: SnapshotTrigger;
    checkpoints?: Checkpoint[];
    timestamp: number;
    content?: string;
    diff?: SnapshotDiff;
}

export interface Snapshot extends EditVersion {
    hash: string;
    /** Chronological captures inside this stage. Each diff steps back from the next capture. */
    earlierEdits?: EditVersion[];
}

export interface RequestLog {
    id: string;
    timestamp: number;
    snapshotIndexRange: [number, number]; // [start, end] inclusive
    promptType: string;
}

export interface FileHistory {
    id: string;
    filePath: string;
    language: string;
    startedAt: number;
    lastModified: number;
    /** Code before the first recorded edit. Null refers to the first snapshot. */
    memoBaseline?: string | null;
    /** Last unreviewed editing stage. Offsets refer to the current tail's content. */
    openEdit?: { index: number; hash: string; session: string; since: number; initialLength?: number; count: number; start: number; end: number; beforeInsertHash?: string };
    snapshots: Snapshot[];
    requestLogs: RequestLog[];
}

export interface SessionIndexItem {
    filePath: string;
    fileName: string;
    language: string;
    lastModified: number;
    fileHash: string;
}

export interface BlogPostDraft {
    filePath: string;
    instructions: string;
    selectedChangeIndices: number[]; // Indices of snapshots that are selected
    diffComments: Record<number, string>; // Map snapshot index to comment
    baseContent?: string;
    // Resolved content for backend
    diffs?: {
        index: number;
        type: 'full' | 'diff';
        content: string | import('./types').SnapshotDiff; // Use imported type or defined structure?
        // Actually SnapshotDiff is defined in this file.
        // content: string | SnapshotDiff;
        timestamp: number;
    }[];
    createdAt: number;
    updatedAt?: number;
}

export interface DiffSelection {
    snapshotIndex: number;
    diffBlock: string;
    userComment: string;
    context: {
        startLine: number;
        endLine: number;
    };
    isSelected: boolean;
}
