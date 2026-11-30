const el = id => document.getElementById(id);

export function renderExportControls({ connected, busy, published, hasEditor, offline, readOnly, fileDisabled }) {
    el('ghost-connect-btn').hidden = connected;
    el('ghost-logo-btn').hidden = !connected;
    if (!connected) el('ghost-actions').hidePopover();
    el('ghost-actions').hidden = !connected;
    el('ghost-connect-btn').disabled = el('ghost-settings-btn').disabled = offline || busy;
    el('ghost-save-btn').textContent = busy ? '저장 중…' : published ? '변경 사항 저장' : '초안 저장';
    el('ghost-save-btn').disabled = el('ghost-publish-btn').disabled = !connected || busy || offline || readOnly;
    el('ghost-publish-btn').hidden = published;
    el('ghost-open-btn').hidden = !hasEditor;
    el('ghost-open-btn').disabled = el('browser-export-btn').disabled = offline;
    for (const id of ['export-btn', 'copy-btn', 'export-html-btn']) el(id).disabled = fileDisabled;
}
