import * as crypto from 'crypto';
import { EditVersion, SnapshotDiff } from '../types';

export function getHash(content: string): string {
    return crypto.createHash('sha256').update(content).digest('hex');
}

export function generateUUID(): string {
    return crypto.randomUUID();
}

export function changedSpan(oldText: string, newText: string): SnapshotDiff {
    const n = oldText.length;
    const m = newText.length;
    let start = 0;

    // Find common prefix
    while (start < n && start < m && oldText[start] === newText[start]) {
        start++;
    }

    let endOld = n;
    let endNew = m;

    // Find common suffix
    // Ensure we don't overlap with the prefix
    while (endOld > start && endNew > start && oldText[endOld - 1] === newText[endNew - 1]) {
        endOld--;
        endNew--;
    }

    return { start, end: endOld, newText: newText.slice(start, endNew) };
}

export function computeDiff(oldText: string, newText: string, edit = changedSpan(oldText, newText)): SnapshotDiff | null {
    const patchBytes = Buffer.byteLength(JSON.stringify({ diff: edit }));
    const fullBytes = Buffer.byteLength(JSON.stringify({ content: newText }));
    return patchBytes < fullBytes ? edit : null;
}

export function restoreEarlierEdit(content: string, edits: EditVersion[], index: number): string | null {
    if (!Number.isInteger(index) || index < 0 || index >= edits.length) return null;
    let from = index;
    while (from < edits.length - 1 && edits[from].content === undefined) from++;
    for (let i = from; i >= index; i--) {
        const edit = edits[i];
        if (edit.content !== undefined) content = edit.content;
        else if (edit.diff && edit.diff.start >= 0 && edit.diff.end >= edit.diff.start && edit.diff.end <= content.length) {
            content = content.slice(0, edit.diff.start) + edit.diff.newText + content.slice(edit.diff.end);
        } else return null;
    }
    return content;
}
