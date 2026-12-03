import { connectWriterSidebar } from './writerSidebar.webview.js';
import { renderMemoStream } from './memoStream.webview.js';
import { renderExportControls } from '../../webview/exportControls';
import { bindAuthorNotices } from './authorNotices.js';
import { createArticleEditor } from './articleEditor.webview.js';
import { renderArticlePreview, setArticleImagePolicy } from './articleImages.webview.js';
import { observeCodeHighlighting } from './codeHighlighting.js';
import { DEFAULT_WRITING_MODEL } from '../../writing/WritingModels';
import { separateArticleTitle } from '../../writing/ArticleContent';

const vscode = acquireVsCodeApi();
observeCodeHighlighting(document.body);
const el = (id) => document.getElementById(id);
let model,
    form = {},
    counter = 0,
    activeTab = 'plan',
    lastMarkdown = '',
    lastPreviewKey = '',
    streaming = false,
    editTimer,
    previewMode = false,
    sourceMode = false,
    outlineOpen = false,
    selectedVersion = '',
    readyVersion = '',
    versionNotices,
    restoreRequest;
let ghostState = { connected: false };
const updateSidebar = connectWriterSidebar(vscode, () => model, selectEditorMode, exportState);
const showAuthorNotices = bindAuthorNotices();
const dirty = new Set(),
    sent = new Map();
const recovered = vscode.getState();
let localRecovery = recovered?.localRecovery;
let recoveryApplied = false, planHistory = recovered?.planHistory;
const imageRequests = new Map();
const deleteArticleButton = el('delete-article-btn');
let deleteRequest;
const modelOptions = [...el('writing-model-options').querySelectorAll('[role=option]')];
// Keep the UI within validatePlan's saved-step limit.
const MAX_MEMOS = 12;
let modelSelectionRequest, modelSelectionNotice = '';
let writingVisible = true, viewedFrame;
const viewedKeys = new Set();
function markDisplayedWriting() {
    if (viewedFrame) return;
    viewedFrame = requestAnimationFrame(() => {
        viewedFrame = undefined;
        if (!writingVisible || document.hidden || !model?.activity) return;
        const articles = activeTab === 'article' && (!streaming || selectedVersion)
            ? selectedVersion ? (readyVersion === selectedVersion ? [selectedVersion] : [])
                : ['title', 'markdown', 'document'].some(key => dirty.has(key)) ? [] : model.activity.articles : [];
        const unseen = { notes: [], articles: articles.filter(key => !viewedKeys.has(key)) };
        if (!unseen.articles.length) return;
        for (const key of unseen.articles) viewedKeys.add(key);
        send('viewedWriting', unseen);
    });
}
function setWritingVisibility(visible) {
    if (visible && !writingVisible) viewedKeys.clear();
    if (!visible && writingVisible) flushPendingEdits();
    writingVisible = visible;
    markDisplayedWriting();
}
document.addEventListener('visibilitychange', () => { markDisplayedWriting(); showWritingDecision(); });
const richEditor = createArticleEditor({
    element: el('rich-editor'), toolbar: el('format-tools'), outline: el('outline-list'),
    onChange(markdown, document) {
        form.document = document;
        changed('document');
        form.markdown = markdown;
        value('article-body', markdown);
        changed('markdown');
    },
    onOpenLink(url) { send('openLink', { url }); },
    onError(message) { vscode.postMessage({ type: 'editorError', message }); },
    async onImageFile(file) {
        const data = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result.split(',')[1]); reader.onerror = () => reject(new Error('이미지를 읽을 수 없습니다.')); reader.readAsDataURL(file); });
        return new Promise((resolve, reject) => { const id = send('importImage', { data }); const timer = setTimeout(() => { imageRequests.delete(id); reject(new Error('이미지 저장 시간이 초과되었습니다. 다시 시도해 주세요.')); }, 30000); imageRequests.set(id, { resolve, reject, timer }); });
    },
});
function height(node) {
    if (node.tagName === 'TEXTAREA' && !node.closest('[hidden]')) {
        node.style.height = 'auto';
        node.style.height = Math.max(node.id === 'article-title' || node.classList.contains('plan-text') ? 0 : 70, node.scrollHeight + 2) + 'px';
    }
}
function stash() {
    vscode.setState({
        filePath: model?.filePath || recovered?.filePath,
        editToken: model?.editToken || recovered?.editToken,
        planHistory,
        fields: Object.fromEntries([...dirty].map((key) => [key, form[key]])),
        localRecovery,
    });
}
function send(type, extra = {}, fields = false) {
    const id = String(++counter),
        payload = fields ? JSON.parse(JSON.stringify(form)) : undefined;
    if (fields) {
        clearTimeout(editTimer);
        editTimer = undefined;
        sent.set(id, payload);
    }
    vscode.postMessage({ type, id, editToken: model?.editToken, ...(fields ? { fields: payload, dirtyKeys: [...dirty], planHistory } : {}), ...extra });
    return id;
}
function changed(key) {
    if (model?.editable === false) return;
    dirty.add(key);
    renderGhost();
    el('save-status').textContent = '저장 중…';
    stash();
    clearTimeout(editTimer);
    editTimer = setTimeout(flushPendingEdits, 250);
}
function flushPendingEdits() {
    if (editTimer && dirty.size && model?.editable !== false) send('save', {}, true);
}
window.addEventListener('blur', flushPendingEdits);
function value(id, text) {
    const node = el(id);
    if (node.value !== (text || '')) node.value = text || '';
    height(node);
}
function action(type, extra = {}) {
    modelSelectionRequest = undefined;
    modelSelectionNotice = '';
    renderWritingModel();
    clearTimeout(editTimer);
    if (model?.error && model.pending && !model.running &&
        ((type === 'prepare' && model.pendingKind === 'prepare_blog') || (type === 'generate' && model.pendingKind === 'write_blog'))) {
        type = 'retry';
    }
    if (model?.editable === false && (type === 'prepare' || type === 'generate')) send(type, extra);
    else send(type, extra, true);
}
// A closed notification leaves its decision pending. Only a new decision or the editor command reopens it.
let lastDecision;
function writingDecision() {
    if (!model || model.writingAllowed === false) return;
    if (!model.editable) return;
    if (localRecovery) return 'recovery';
    if (model.candidate) return 'candidate';
}
function showWritingDecision(reopen = false) {
    const kind = writingDecision();
    if (!kind) {
        lastDecision = undefined;
        if (reopen) send('reviewWritingError');
        return;
    }
    const candidateId = kind === 'candidate' ? model.candidateId : undefined;
    const key = JSON.stringify([kind, model.editToken, candidateId]);
    if (!reopen && (lastDecision?.key === key || !writingVisible || document.hidden)) return;
    if (lastDecision?.key !== key) lastDecision = { key, id: String(++counter) };
    send('showWritingDecision', { kind, candidateId, decisionId: lastDecision.id });
}
function range() {
    const p = form.plan;
    if (!p) return;
    el('range-info').textContent =
        p.start === p.end
            ? `변경 #${p.start + 1} 선택됨`
            : `변경 #${p.start + 1}–${p.end + 1} 선택됨 · ${p.end - p.start + 1}개`;
    for (const key of ['start', 'end']) {
        el('range-' + key).max = String(model.count - 1);
        el('range-' + key).value = String(p[key]);
        el(key + '-label').textContent = '#' + (p[key] + 1);
    }
    const denominator = Math.max(1, model.count - 1);
    el('timeline-range').style.left = (p.start / denominator) * 100 + '%';
    el('timeline-range').style.width =
        (model.count === 1 ? 100 : ((p.end - p.start) / denominator) * 100) + '%';
}
function diffDisclosure(start, end) {
    const details = document.createElement('details'),
        summary = document.createElement('summary');
    summary.className = 'diff-toggle';
    summary.textContent = '코드 변화 보기';
    details.appendChild(summary);
    const holder = document.createElement('div');
    details.appendChild(holder);
    details.addEventListener('toggle', () => {
        if (!details.open || holder.childElementCount) return;
        for (let index = start; index <= end; index++) {
            const item = document.createElement('details'),
                label = document.createElement('summary'),
                pre = document.createElement('pre');
            label.textContent = '변경 #' + (index + 1);
            pre.className = 'diff-code';
            pre.dataset.diff = String(index);
            pre.textContent = '불러오는 중…';
            item.append(label, pre);
            holder.appendChild(item);
            item.addEventListener('toggle', () => {
                if (item.open) send('diff', { index });
            });
            if (start === end) item.open = true;
        }
    });
    return details;
}
function insertMemo(index) {
    const plan = form.plan;
    if (!plan || model?.editable === false || plan.steps.length >= MAX_MEMOS) return;
    const inRange = step => step.end >= plan.start && step.start <= plan.end;
    const neighbor = plan.steps.slice(index).find(inRange) || plan.steps.slice(0, index).reverse().find(inRange);
    plan.steps.splice(index, 0, {
        title: '', body: '',
        start: Math.max(plan.start, neighbor?.start ?? plan.start),
        end: Math.min(plan.end, neighbor?.end ?? plan.end),
    });
    changed('plan');
    renderSteps();
    el('step-body-' + index).focus();
}
function memoInsertion(index, label) {
    const row = document.createElement('div');
    row.className = 'memo-insertion';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'quiet memo-add';
    button.textContent = '메모 추가';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', () => insertMemo(index));
    row.appendChild(button);
    return row;
}
function renderSteps() {
    const container = el('steps'),
        plan = form.plan;
    if (!plan) return;
    const visible = plan.steps.map((step, index) => ({ step, index }))
        .filter(({ step }) => step.end >= plan.start && step.start <= plan.end);
    const structure = JSON.stringify([plan.start, plan.end, plan.steps.map((s) => [s.start, s.end])]);
    if (container.dataset.structure !== structure) {
        container.replaceChildren();
        container.dataset.structure = structure;
        container.appendChild(memoInsertion(visible[0]?.index ?? plan.steps.length, '첫 메모 추가'));
        visible.forEach(({ step, index }, position) => {
            const label = `메모 #${position + 1}`;
            const section = document.createElement('section');
            section.className = 'step';
            section.setAttribute('aria-labelledby', 'memo-label-' + index);
            const row = document.createElement('div');
            row.className = 'step-heading';
            const number = document.createElement('h3');
            number.id = 'memo-label-' + index;
            number.textContent = label;
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'quiet step-remove';
            remove.textContent = '삭제';
            remove.setAttribute('aria-label', `${label} 삭제`);
            remove.addEventListener('click', () => {
                if (model?.editable === false) return;
                form.plan.steps.splice(index, 1);
                changed('plan');
                renderSteps();
                const remaining = container.querySelectorAll('.step textarea[id^=step-body-]');
                (remaining[Math.min(position, remaining.length - 1)] || container.querySelector('.memo-add')).focus();
            });
            row.append(number, remove);
            const title = document.createElement('textarea');
            title.className = 'plan-text step-title';
            title.rows = 1;
            title.id = 'step-title-' + index;
            title.maxLength = 300;
            title.placeholder = '메모 제목 (선택)';
            title.setAttribute('aria-label', `${label} 제목`);
            title.addEventListener('input', () => {
                form.plan.steps[index].title = title.value;
                height(title);
                changed('plan');
            });
            const body = document.createElement('textarea');
            body.className = 'plan-text step-body';
            body.id = 'step-body-' + index;
            body.rows = 1;
            body.maxLength = 12000;
            body.placeholder = '바꾼 내용과 이유를 적어보세요.';
            body.setAttribute('aria-label', `${label} 내용`);
            body.addEventListener('input', () => {
                form.plan.steps[index].body = body.value;
                height(body);
                changed('plan');
            });
            const start = Math.max(step.start, plan.start), end = Math.min(step.end, plan.end);
            const code = diffDisclosure(start, end);
            code.querySelector('summary').textContent = `변경 #${start + 1}${start === end ? '' : '–' + (end + 1)} · 코드 변화 보기`;
            section.append(row, title, body, code);
            container.appendChild(section);
            container.appendChild(memoInsertion(index + 1, `${label} 뒤에 메모 추가`));
        });
    }
    visible.forEach(({ step, index }) => {
        value('step-title-' + index, step.title);
        value('step-body-' + index, step.body);
    });
    const editable = model?.editable !== false;
    container.querySelectorAll('input, textarea').forEach(node => { node.readOnly = !editable; });
    container.querySelectorAll('.step-remove').forEach(button => { button.disabled = !editable; });
    container.querySelectorAll('.memo-add').forEach(button => { button.disabled = !editable || plan.steps.length >= MAX_MEMOS; });
    el('memo-limit').hidden = plan.steps.length < MAX_MEMOS;
}
function switchTab(tab) {
    updateSidebar();
    activeTab = tab;
    el('plan-options').hidden = tab !== 'plan';
    el('plan-view').hidden = tab !== 'plan';
    el('article-view').hidden = tab !== 'article';
    for (const name of ['plan', 'article']) {
        const button = el(name + '-tab');
        button.setAttribute('aria-selected', String(name === tab));
        button.tabIndex = name === tab ? 0 : -1;
    }
    updateAuthorNotices();
    document.querySelectorAll('textarea').forEach(height);
    markDisplayedWriting();
}
function renderEditorMode() {
    updateSidebar();
    const browsing = !!selectedVersion;
    const preview = !streaming && previewMode, source = !streaming && sourceMode && !previewMode;
    el('rich-editor').hidden = preview || source;
    el('body-field').hidden = !source;
    el('article-preview').hidden = !preview;
    el('format-bar').hidden = browsing || preview || source;
    el('source-btn').hidden = el('preview-btn').hidden = streaming || browsing || !model?.showAdvancedWritingViews;
    el('source-btn').setAttribute('aria-pressed', String(source));
    el('preview-btn').setAttribute('aria-pressed', String(preview));
    el('preview-btn').textContent = preview ? '편집으로 돌아가기' : '미리보기';
    el('article-outline').hidden = !outlineOpen || browsing || preview || source;
    el('outline-toggle').setAttribute('aria-expanded', String(!el('article-outline').hidden));
    el('outline-toggle').disabled = browsing || preview || source;
    el('insert-block-btn').disabled = streaming || model?.editable === false;
    richEditor.setActive(el('article-empty').hidden && !browsing && !preview && !source);
    document.querySelectorAll('textarea').forEach(height);
}
function updateAuthorNotices() {
    if (!model) return;
    const candidate = model.candidate ? model.candidateNotices : undefined;
    if (activeTab === 'plan') showAuthorNotices('메모 알림', el('plan-content').classList.contains('memo-replaced') ? [] : model.planNotices, '메모에 반영', candidate);
    else if (selectedVersion) showAuthorNotices('이전 버전 알림', versionNotices, '본문에 반영', candidate);
    else showAuthorNotices('현재 글 알림', streaming ? [] : model.articleNotices, '본문에 반영', candidate);
}
function renderVersions() {
    const versions = model.versions || [], select = el('version-select');
    if (selectedVersion && !versions.some(version => version.id === selectedVersion)) {
        selectedVersion = '';
        readyVersion = '';
    }
    renderGhost();
    const structure = JSON.stringify(versions);
    if (select.dataset.structure !== structure) {
        select.dataset.structure = structure;
        const current = document.createElement('option');
        current.value = '';
        current.textContent = '현재 글';
        select.replaceChildren(current);
        versions.slice().reverse().forEach((version, index) => {
            const option = document.createElement('option');
            option.value = version.id;
            const date = new Date(version.at).toLocaleString('ko-KR', {
                month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
            });
            option.textContent = `${index + 1}개 전 · ${date} · ${version.title || '제목 없음'}`;
            select.appendChild(option);
        });
    }
    select.value = selectedVersion;
    select.disabled = !!restoreRequest;
    const browsing = !!selectedVersion, loading = browsing && readyVersion !== selectedVersion;
    el('versions-box').hidden = !versions.length;
    el('version-older-btn').disabled = !!restoreRequest || select.selectedIndex >= select.options.length - 1;
    el('version-newer-btn').disabled = !!restoreRequest || select.selectedIndex <= 0;
    el('restore-version-btn').hidden = !browsing;
    el('restore-version-btn').disabled = streaming || model.editable === false || loading || !!restoreRequest;
    el('current-article').hidden = browsing;
    el('version-preview').hidden = !browsing;
    updateAuthorNotices();
    renderEditorMode();
    markDisplayedWriting();
}
function renderMemoVersions() {
    const versions = model.memoVersions || [], select = el('memo-version');
    el('memo-versions').hidden = !versions.length;
    const structure = JSON.stringify(versions);
    if (select.dataset.structure !== structure) {
        const previous = select.value;
        select.replaceChildren(...versions.map(version => {
            const date = new Date(version.at).toLocaleString('ko-KR', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
            return new Option(`${date} · ${version.title || '제목 없음'}`, version.id);
        }));
        if (versions.some(version => version.id === previous)) select.value = previous;
        select.dataset.structure = structure;
    }
    select.disabled = el('restore-memo-btn').disabled = !versions.length || model.editable === false || !!model.pending || !!model.running;
}
function chooseVersion(id) {
    if (restoreRequest || id === selectedVersion) return;
    selectedVersion = id;
    readyVersion = '';
    el('version-title').textContent = '';
    el('version-body').replaceChildren();
    versionNotices = undefined;
    el('version-status').textContent = '이전 버전을 불러오는 중…';
    renderVersions();
    if (id) send('previewVersion', { versionId: id });
    document.querySelectorAll('textarea').forEach(height);
}
function renderWritingMode() {
    updateSidebar();
    value('writing-mode', form.writingMode || 'evolution');
}
function renderWritingModel() {
    updateSidebar();
    const selected = modelOptions.some(option => option.value === form.writingModel) ? form.writingModel : DEFAULT_WRITING_MODEL;
    for (const option of modelOptions) option.setAttribute('aria-selected', String(option.value === selected));
    const selectedOption = modelOptions.find(option => option.value === selected);
    el('writing-model-value').textContent = selectedOption.textContent;
    const paidOnly = selectedOption.dataset.paid === 'true';
    el('writing-model-help').hidden = !paidOnly;
    if (paidOnly) el('writing-model').setAttribute('aria-describedby', 'writing-model-help');
    else el('writing-model').removeAttribute('aria-describedby');
    el('writing-model-hint').textContent = modelSelectionRequest ? '유료 크레딧을 확인하고 있습니다.'
        : modelSelectionNotice;
    el('writing-model').setAttribute('aria-busy', String(!!modelSelectionRequest));
    if (el('writing-model-hint').textContent) el('writing-model').setAttribute('aria-describedby', [paidOnly ? 'writing-model-help' : '', 'writing-model-hint'].filter(Boolean).join(' '));
    el('writing-model').disabled = model.backendEnabled === false || model.editable === false || (!model.updatingMemos && (!!model.pending || !!model.running));
    if (el('writing-model').disabled) closeModelOptions();
}
function closeModelOptions(restoreFocus = false) {
    el('writing-model-options').hidden = true;
    el('writing-model').setAttribute('aria-expanded', 'false');
    if (restoreFocus) el('writing-model').focus();
}
function openModelOptions() {
    if (el('writing-model').disabled) return;
    el('writing-model-options').hidden = false;
    el('writing-model').setAttribute('aria-expanded', 'true');
    modelOptions.find(option => option.getAttribute('aria-selected') === 'true').focus();
}
function render() {
    form = separateArticleTitle(form);
    const busy = !model.updatingMemos && model.backendEnabled !== false && !!(model.pending || model.running) && !model.error;
    const writing = model.pending && model.pendingKind === 'write_blog';
    const wasStreaming = streaming;
    streaming = !!(writing && busy);
    const editable = model.editable !== false;
    const failed = model.pending && !model.running && !!model.error;
    el('file-name').textContent = model.fileName;
    el('preparing').hidden = !!form.plan || busy;
    el('prepare-empty-btn').hidden = !!form.plan || (!!model.pending && !failed) || !!model.running || !!model.candidate;
    el('preparing').querySelector('p').textContent = model.error
        ? '안내를 확인한 뒤 다시 시도할 수 있어요.'
        : '아직 생성된 메모가 없습니다.';
    el('plan-content').hidden = !form.plan;
    el('memo-updating').hidden = !model.updatingMemos;
    renderMemoStream(model);
    renderMemoVersions();
    el('cancel-write-btn').hidden = !(writing && busy && editable);
    el('generate-btn').hidden = !el('cancel-write-btn').hidden || (!form.plan && !form.markdown);
    el('prepare-btn').hidden = !form.plan;
    el('generate-btn').disabled = !form.plan || (model.pending && !model.updatingMemos && !(failed && writing));
    el('generate-label').textContent = failed && writing ? '글쓰기 다시 시도' : model.pending && !model.updatingMemos
        ? (model.pendingKind === 'prepare_blog' || !form.plan ? '준비 중…' : '작성 중…')
        : form.markdown ? '글 다시 쓰기' : '글쓰기';
    el('prepare-btn').disabled = model.pending && !model.updatingMemos && !(failed && !writing);
    value('instructions', form.instructions);
    renderWritingMode();
    el('writing-mode').disabled = !editable;
    value('writing-style', form.writingStyle || 'plain');
    value('custom-style', form.customStyle);
    el('custom-style-field').hidden = form.writingStyle !== 'custom';
    el('writing-style').disabled = !editable;
    height(el('custom-style'));
    if (form.plan) {
        value('plan-title', form.plan.title);
        value('summary', form.plan.summary);
        range();
        renderSteps();
    }
    value('article-title', streaming ? form.plan?.title || form.title : form.title);
    value('article-body', form.markdown);
    richEditor.setMarkdown(form.markdown, editable && !streaming, form.document, model.images,
        streaming ? model.streamMarkdown || '' : undefined);
    const hasArticle = !!(streaming || form.markdown || form.title || form.document || model.versions.length);
    el('article-empty').hidden = hasArticle;
    el('article-toolbar').hidden = el('document-layout').hidden = !hasArticle;
    deleteArticleButton.hidden = !hasArticle || streaming;
    deleteArticleButton.disabled = !editable || model.pending || model.running || !!deleteRequest;
    const previewKey = model.showAdvancedWritingViews ? JSON.stringify([form.markdown, form.document]) : '';
    if (streaming && !wasStreaming) {
        selectedVersion = readyVersion = '';
        switchTab('article');
        if (writingVisible) window.scrollTo(0, 0);
    } else if (form.markdown && !lastMarkdown) switchTab('article');
    if (!streaming && previewKey !== lastPreviewKey && previewMode) send('preview');
    lastMarkdown = form.markdown || '';
    if (!streaming) lastPreviewKey = previewKey;
    if (wasStreaming && !hasArticle) switchTab('plan');
    renderVersions();
    document.querySelectorAll('textarea, input:not([type="range"])').forEach(node => { node.readOnly = !editable; });
    el('article-title').readOnly = el('article-body').readOnly = !editable || streaming;
    document.querySelectorAll('input[type="range"]').forEach(node => { node.disabled = !editable; });
    el('prepare-empty-btn').disabled = false;
    el('contest-backend-notice').hidden = model.backendEnabled !== false;
    if (model.writingAllowed === false || model.backendEnabled === false || (!editable && (model.pending || model.running))) {
        for (const id of ['generate-btn', 'prepare-btn', 'prepare-empty-btn']) el(id).disabled = true;
    }
    el('start-draft').hidden = !!form.plan;
    el('draft-hint').textContent = !form.plan ? '풀이 메모를 먼저 준비해 주세요.'
        : model.backendEnabled === false ? '대회 모드에서는 AI 초안을 만들 수 없어요.'
        : '풀이 메모로 초안을 만든 뒤 여기에서 다듬으세요.';
    renderWritingModel();
    stash();
    showWritingDecision();
}
window.addEventListener('message', (event) => {
    const message = event.data;
    if (deleteRequest && message.id === deleteRequest && ['ack', 'obsoleteAction', 'saveError'].includes(message.type)) {
        deleteRequest = undefined;
        el('article-view').inert = false;
        if (message.type === 'ack') {
            for (const key of ['title', 'markdown', 'document']) {
                dirty.delete(key);
                if (localRecovery) delete localRecovery[key];
            }
            if (localRecovery && !Object.keys(localRecovery).length) localRecovery = undefined;
            stash();
            el('article-tab').focus();
        }
    }
    if (message.type === 'memoStream') {
        if (model?.pendingKind === 'prepare_blog' && model.pendingId === message.requestId) {
            model.streamMemo = message.text;
            renderMemoStream(model);
            if (model.replacingMemos && !el('author-notices').hidden) updateAuthorNotices();
        }
        return;
    }
    if (message.type === 'reviewWritingNotice') { showWritingDecision(true); return; }
    if (message.type === 'writingDecisionChoice') {
        if (!lastDecision || message.decisionId !== lastDecision.id || message.kind !== writingDecision() ||
            message.editToken !== model.editToken || message.candidateId !== (message.kind === 'candidate' ? model.candidateId : undefined)) return;
        if (message.kind === 'recovery' && message.action === 'recover') recoverInput();
        if (message.kind === 'candidate' && ['applyCandidate', 'discardCandidate'].includes(message.action)) {
            action(message.action, { candidateId: model.candidateId });
        }
        return;
    }
    if (message.type === 'retryWriting') {
        if (model?.error && model.errorId === message.errorId && model.pendingId === message.pendingId &&
            model.editToken === message.editToken && model.editable && !model.running &&
            model.backendEnabled !== false && model.writingAllowed !== false) {
            action(message.action, { errorId: message.errorId, pendingId: message.pendingId });
        }
        return;
    }
    if (message.type === 'writingVisibility') { setWritingVisibility(message.visible); showWritingDecision(); return; }
    if (message.type === 'writingModelChecked' || message.type === 'saveError' && message.id === modelSelectionRequest?.id) {
        const request = modelSelectionRequest;
        if (!request || message.id !== request.id) return;
        modelSelectionRequest = undefined;
        if (model?.editable !== false && (!model.pending && !model.running || model.updatingMemos)
            && request.editToken === model.editToken) {
            if (message.allowed === true && message.editToken === request.editToken && message.writingModel === request.value) {
                form.writingModel = request.value;
                changed('writingModel');
            } else modelSelectionNotice = message.message || '사용 가능 여부를 확인하지 못해 이전 모델을 유지했습니다.';
        }
        renderWritingModel();
        return;
    }
    if (message.type === 'imageReady' || message.type === 'saveError' && imageRequests.has(message.id)) {
        const request = imageRequests.get(message.id); if (request) { clearTimeout(request.timer); imageRequests.delete(message.id); if (message.type === 'imageReady') request.resolve(message); else request.reject(new Error(message.message)); }
        return;
    }
    if (message.type === 'ghost') { ghostState = message.state || { connected: false }; renderGhost(); return; }
    if (message.type === 'model') {
        el('sync-status').textContent = message.syncLabel || '';
        el('view-sync-failures').hidden = !message.hasSyncFailures;
        setArticleImagePolicy(message.backendEnabled !== false, message.localImageBase);
        el('notice-panel').dataset.language = message.language || '';
        document.body.classList.toggle('writing-locked', message.writingAllowed === false);
        setWritingVisibility(message.writingVisible !== false);
        if (message.editable === false || ((message.pending || message.running) && !message.updatingMemos) || message.editToken !== model?.editToken) {
            modelSelectionRequest = undefined;
            modelSelectionNotice = '';
        }
        if (message.ghost) ghostState = message.ghost;
        if (message.editable === false || (model?.editToken && message.editToken !== model.editToken)) {
            const unsaved = [...dirty].filter(key => JSON.stringify(form[key]) !== JSON.stringify(message[key]));
            if (unsaved.length) localRecovery = Object.fromEntries(unsaved.map(key => [key, structuredClone(form[key])]));
            dirty.clear(); sent.clear(); clearTimeout(editTimer);
            editTimer = undefined;
        }
        if (!dirty.has('plan') && (recoveryApplied || !recovered?.fields?.plan)) planHistory = message.historyVersion;
        model = message;
        if (!model.showAdvancedWritingViews) {
            sourceMode = false;
            previewMode = false;
        }
        for (const key of ['plan', 'instructions', 'writingModel', 'writingMode', 'writingStyle', 'customStyle', 'title', 'markdown', 'document']) {
            if (!dirty.has(key)) form[key] = structuredClone(message[key]);
        }
        if (!recoveryApplied) {
            recoveryApplied = true;
            if (recovered?.filePath === model.filePath && recovered.fields && Object.keys(recovered.fields).length) {
                if (model.editable === false || (recovered.editToken && recovered.editToken !== model.editToken)) localRecovery ||= recovered.fields;
                else {
                    for (const [key, val] of Object.entries(recovered.fields)) {
                        if (['plan', 'instructions', 'writingModel', 'writingMode', 'writingStyle', 'customStyle', 'title', 'markdown', 'document'].includes(key)) {
                            form[key] = val;
                            dirty.add(key);
                        }
                    }
                    if (dirty.size) send('save', {}, true);
                }
            }
        }
        render();
    } else if (message.type === 'obsoleteAction') {
        sent.delete(message.id);
        if (dirty.size && model.editable) send('save', {}, true);
    } else if (message.type === 'ack') {
        const fields = sent.get(message.id);
        if (fields) {
            for (const key of [...dirty]) {
                if (JSON.stringify(form[key]) === JSON.stringify(fields[key])) dirty.delete(key);
            }
            sent.delete(message.id);
            stash();
            if (!dirty.size) el('save-status').textContent = '저장됨';
        }
        if (message.id === restoreRequest) {
            restoreRequest = undefined;
            selectedVersion = '';
            renderVersions();
        }
    } else if (message.type === 'saveError') {
        el('save-status').textContent = '저장 확인 필요';
        if (message.id === restoreRequest) {
            restoreRequest = undefined;
            renderVersions();
        }
    } else if (message.type === 'preview') {
        if (!model?.showAdvancedWritingViews) return;
        renderArticlePreview(el('article-preview'), message.html);
        renderEditorMode();
    } else if (message.type === 'versionPreview') {
        if (!selectedVersion || message.versionId !== selectedVersion) return;
        readyVersion = message.versionId;
        el('version-status').textContent = '이전 버전 미리보기';
        el('version-title').textContent = message.title || '제목 없음';
        renderArticlePreview(el('version-body'), message.html);
        versionNotices = message.notices;
        renderVersions();
    } else if (message.type === 'diff') {
        document.querySelectorAll(`[data-diff="${message.index}"]`).forEach((pre) => {
            pre.replaceChildren();
            const lines = message.text.split('\n');
            for (const line of lines.slice(0, 1500)) {
                const span = document.createElement('span');
                span.className =
                    'diff-line' +
                    (line.startsWith('+')
                        ? ' diff-added'
                        : line.startsWith('-')
                          ? ' diff-removed'
                          : '');
                span.textContent = line || ' ';
                pre.appendChild(span);
            }
            if (lines.length > 1500) {
                pre.appendChild(
                    document.createTextNode('\n… 큰 변경은 앞부분 1,500줄만 표시합니다.'),
                );
            }
        });
    }
});
function recoverInput() {
    for (const [key, value] of Object.entries(localRecovery)) { form[key] = structuredClone(value); dirty.add(key); }
    localRecovery = undefined;
    render();
    action('save');
}
for (const [id, key] of [
    ['instructions', 'instructions'],
    ['custom-style', 'customStyle'],
    ['article-title', 'title'],
    ['article-body', 'markdown'],
]) {
    el(id).addEventListener('input', (event) => {
        form[key] = event.target.value;
        height(event.target);
        changed(key);
        if (key === 'markdown') { form.document = null; changed('document'); richEditor.setMarkdown(form.markdown, model?.editable !== false); }
    });
}
el('writing-mode').addEventListener('change', (event) => {
    form.writingMode = event.target.value;
    changed('writingMode');
    renderWritingMode();
});
el('writing-model').addEventListener('click', () => {
    if (el('writing-model-options').hidden) openModelOptions();
    else closeModelOptions();
});
el('writing-model').addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); openModelOptions(); }
});
for (const option of modelOptions) {
    option.addEventListener('click', () => {
        if (el('writing-model').disabled) return;
        modelSelectionRequest = undefined;
        modelSelectionNotice = '';
        if ((form.writingModel || DEFAULT_WRITING_MODEL) !== option.value) {
            if (option.dataset.paid === 'true') {
                modelSelectionRequest = { id: send('checkWritingModel', { writingModel: option.value }),
                    value: option.value, editToken: model.editToken };
            } else {
                form.writingModel = option.value;
                changed('writingModel');
            }
        }
        renderWritingModel();
        closeModelOptions(true);
    });
}
el('writing-model-options').addEventListener('keydown', event => {
    const index = modelOptions.indexOf(document.activeElement);
    let next;
    if (event.key === 'ArrowDown') next = (index + 1) % modelOptions.length;
    else if (event.key === 'ArrowUp') next = (index + modelOptions.length - 1) % modelOptions.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = modelOptions.length - 1;
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeModelOptions(true); }
    else if (event.key === 'Tab') closeModelOptions(true);
    else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const match = modelOptions.findIndex(option => option.textContent.toLowerCase().startsWith(event.key.toLowerCase()));
        if (match >= 0) next = match;
    }
    if (next !== undefined) { event.preventDefault(); modelOptions[next].focus(); }
});
document.addEventListener('pointerdown', event => {
    if (!el('model-select').contains(event.target)) closeModelOptions();
});
el('model-select').addEventListener('focusout', event => {
    if (!el('model-select').contains(event.relatedTarget)) closeModelOptions();
});
el('writing-style').addEventListener('change', (event) => {
    form.writingStyle = event.target.value;
    changed('writingStyle');
    el('custom-style-field').hidden = form.writingStyle !== 'custom';
    height(el('custom-style'));
});
el('plan-title').addEventListener('input', (event) => {
    form.plan.title = event.target.value;
    height(event.target);
    changed('plan');
});
el('summary').addEventListener('input', (event) => {
    form.plan.summary = event.target.value;
    height(event.target);
    changed('plan');
});
el('prepare-empty-btn').addEventListener('click', () => action('prepare'));
function deleteArticle() {
    if (deleteArticleButton.disabled || deleteRequest) return;
    flushPendingEdits();
    deleteRequest = send('deleteArticle', { publicationId: model.publicationId });
    deleteArticleButton.disabled = true;
    el('article-view').inert = true;
}
deleteArticleButton.addEventListener('dblclick', deleteArticle);
deleteArticleButton.addEventListener('click', event => {
    if (event.detail === 0) deleteArticle(); // Native keyboard and assistive-technology activation.
});
el('restore-memo-btn').addEventListener('click', () => {
    clearTimeout(editTimer);
    send('restoreMemo', { versionId: el('memo-version').value }, true);
});
el('version-select').addEventListener('change', event => chooseVersion(event.target.value));
for (const [id, offset] of [['version-older-btn', 1], ['version-newer-btn', -1]]) {
    el(id).addEventListener('click', () => {
        const select = el('version-select');
        const option = select.options[select.selectedIndex + offset];
        if (option) chooseVersion(option.value);
    });
}
el('restore-version-btn').addEventListener('click', () => {
    if (!selectedVersion || model.editable === false || restoreRequest) return;
    clearTimeout(editTimer);
    restoreRequest = send('restore', { versionId: selectedVersion }, true);
    renderVersions();
});
for (const key of ['start', 'end']) {
    el('range-' + key).addEventListener('input', (event) => {
        const p = form.plan,
            index = Number(event.target.value);
        p[key] = index;
        if (p.start > p.end) p[key === 'start' ? 'end' : 'start'] = index;
        // Keep the author's text, while excluding explanations whose code is outside the new range.
        // Excluded explanations remain saved so widening the range restores the author's text.
        changed('plan');
        range();
        renderSteps();
        if (el('range-details').open) {
            el('range-changes').replaceChildren(diffDisclosure(p.start, p.end));
        }
    });
}
el('range-details').addEventListener('toggle', () => {
    if (!el('range-details').open || !model) return;
    const holder = el('range-changes');
    holder.replaceChildren();
    holder.appendChild(diffDisclosure(form.plan.start, form.plan.end));
});
for (const [id, type] of [
    ['generate-btn', 'generate'],
    ['prepare-btn', 'prepare'],
]) {
    el(id).addEventListener('click', () => {
        if (type === 'generate') chooseVersion('');
        action(type);
    });
}
for (const [id, type, format] of [['copy-btn', 'copy'], ['export-btn', 'export', 'markdown'], ['export-html-btn', 'export', 'html']]) {
    el(id).addEventListener('click', () => {
        el('export-menu').hidePopover();
        if (selectedVersion) send(type, { versionId: selectedVersion, format });
        else { clearTimeout(editTimer); send(type, { format }, true); }
    });
}
el('cancel-write-btn').addEventListener('click', () => send('cancel'));
for (const name of ['plan', 'article']) {
    el(name + '-tab').addEventListener('click', () => {
        if (activeTab === name) return;
        switchTab(name);
        window.scrollTo(0, 0);
    });
}
el('view-tabs').addEventListener('keydown', event => {
    let next;
    if (event.key === 'Home') next = 'plan';
    else if (event.key === 'End') next = 'article';
    else if (['ArrowLeft', 'ArrowRight'].includes(event.key)) next = activeTab === 'plan' ? 'article' : 'plan';
    else return;
    event.preventDefault();
    el(next + '-tab').focus();
    el(next + '-tab').click();
});
el('start-draft').addEventListener('click', () => {
    el('plan-tab').focus();
    el('plan-tab').click();
});
window.addEventListener('resize', () => document.querySelectorAll('textarea').forEach(height));
// Wrapped options and version controls can change height in narrow editor panes.
const toolbarObserver = new ResizeObserver(entries => {
    for (const { target } of entries) {
        document.documentElement.style.setProperty('--' + target.id + '-height', target.getBoundingClientRect().height + 'px');
    }
});
toolbarObserver.observe(el('writing-header'));
toolbarObserver.observe(el('article-toolbar'));
window.addEventListener('pagehide', () => {
    if (dirty.size) send('save', {}, true);
});
send('ready');

function selectEditorMode(mode) {
    if (streaming || (!model?.showAdvancedWritingViews && mode !== 'edit')) return;
    previewMode = mode === 'preview';
    if (!previewMode) sourceMode = mode === 'source';
    renderEditorMode();
    if (previewMode) action('preview');
    else if (sourceMode) el('article-body').focus({ preventScroll: true });
    else richEditor.focus({ preventScroll: true });
}
el('preview-btn').addEventListener('click', () => selectEditorMode(previewMode ? (sourceMode ? 'source' : 'edit') : 'preview'));
el('source-btn').addEventListener('click', () => selectEditorMode(sourceMode && !previewMode ? 'edit' : 'source'));
el('outline-toggle').addEventListener('click', () => { outlineOpen = !outlineOpen; renderEditorMode(); });
el('export-menu').addEventListener('toggle', event => {
    if (event.newState !== 'open') return;
    const menu = event.currentTarget, rect = el('export-menu-btn').getBoundingClientRect();
    menu.style.top = Math.max(8, Math.min(rect.bottom + 5, innerHeight - menu.offsetHeight - 8)) + 'px';
    menu.style.left = Math.max(8, Math.min(rect.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8)) + 'px';
});
document.querySelectorAll('.action-menu').forEach(menu => menu.addEventListener('keydown', event => {
    if (event.target.closest('[popover]') !== menu) return;
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = [...menu.querySelectorAll('button:not(:disabled)')].filter(button => !button.hidden && button.closest('[popover]') === menu);
    if (!buttons.length) return;
    event.preventDefault();
    const current = buttons.indexOf(document.activeElement);
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[index].focus();
}));
document.querySelectorAll('.article-preview, .export-hint').forEach(container => container.addEventListener('click', (event) => {
    const link = event.target.closest('a');
    if (link) {
        event.preventDefault();
        send('openLink', { url: link.href });
    }
}));

function exportState() {
    return {
        connected: ghostState.connected, busy: !!ghostState.busy, published: ghostState.status === 'published',
        hasEditor: !!ghostState.editorUrl, offline: model?.backendEnabled === false,
        readOnly: streaming || model?.editable === false || !!selectedVersion,
        fileDisabled: selectedVersion ? readyVersion !== selectedVersion : streaming,
    };
}
function renderGhost() {
    const g = ghostState;
    renderExportControls(exportState());
    updateSidebar();
    el('ghost-status').hidden = !g.connected && !g.error;
    if (!g.connected && !g.busy && !g.error) {
        el('ghost-status').textContent = '';
        return;
    }
    el('ghost-status').textContent = g.error || (g.busy ? 'Ghost에 저장하고 있어요. 계속 편집해도 됩니다.' : g.postId ? `${new URL(g.site).host} · ${g.status === 'published' ? '게시됨' : '초안'}${g.synced && !dirty.has('markdown') && !dirty.has('title') && !dirty.has('document') ? ' · 최신 내용 저장됨' : ' · 변경 사항을 저장해 주세요'}` : `${new URL(g.site).host} · Ghost에 연결됨`);
}
for (const [id, type] of [['ghost-save-btn', 'ghostSave'], ['ghost-publish-btn', 'ghostPublish'], ['ghost-connect-btn', 'ghostConnect'], ['ghost-settings-btn', 'ghostConnect'], ['ghost-open-btn', 'ghostOpen']]) {
    el(id).onclick = () => {
        el('export-menu').hidePopover();
        const save = type === 'ghostSave' || type === 'ghostPublish';
        if (save) clearTimeout(editTimer);
        send(type, {}, save);
    };
}
el('browser-export-btn').onclick = () => {
    el('export-menu').hidePopover();
    send('openLink', { url: 'https://ps-blogself.shinem.dev/browser-extension' });
};

el('view-sync-failures').onclick = () => vscode.postMessage({ type: 'viewSyncFailures' });
