import { parse } from 'jsonc-parser';

// The server sends the whole JSON prefix on every event, including on reconnect.
// Project only visible text. Ranges and author notices need the validated result.
export function renderMemoStream(model) {
    const root = document.getElementById('memo-stream');
    const steps = document.getElementById('memo-stream-steps');
    const active = model.pendingKind === 'prepare_blog' && model.pending && model.running && !model.error && model.backendEnabled !== false;
    const saved = document.getElementById('plan-content');
    const replacing = active && model.replacingMemos;
    saved.inert = !!replacing;
    let plan;
    if (active && typeof model.streamMemo === 'string' && model.streamMemo.length <= 250000) {
        try { plan = parse(model.streamMemo); } catch { /* Wait for the next snapshot. */ }
    }
    const text = (value, limit) => typeof value === 'string' ? value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '') : '';
    const title = text(plan?.title, 300), summary = text(plan?.summary, 12000);
    const notes = (Array.isArray(plan?.steps) ? plan.steps.slice(0, 12) : [])
        .map(step => ({ title: text(step?.title, 300), body: text(step?.body, 12000) }))
        .filter(step => step.title || step.body);
    const received = replacing && typeof model.streamMemo === 'string' && model.streamMemo.length > 0;
    saved.classList.toggle('memo-replaced', !!received);
    root.hidden = !received && !title && !summary && !notes.length;
    const setText = (node, value) => { if (node.textContent !== value) node.textContent = value; };
    setText(document.getElementById('memo-stream-title'), title);
    setText(document.getElementById('memo-stream-summary'), summary);
    document.getElementById('memo-stream-heading').hidden = !title && !summary;
    while (steps.childElementCount > notes.length) steps.lastElementChild.remove();
    if (root.hidden) return;

    if (model.appendingMemos && saved.nextElementSibling !== root) saved.after(root);
    if (!model.appendingMemos && saved.previousElementSibling !== root) saved.before(root);
    notes.forEach((note, index) => {
        let card = steps.children[index]?.lastElementChild;
        if (!card) {
            const row = document.createElement('div');
            const arrow = document.createElement('div');
            arrow.className = 'memo-insertion';
            arrow.setAttribute('aria-hidden', 'true');
            card = document.createElement('section');
            card.className = 'step';
            card.append(document.createElement('h3'), document.createElement('p'));
            row.append(arrow, card);
            steps.appendChild(row);
        }
        setText(card.firstElementChild, note.title);
        setText(card.lastElementChild, note.body);
    });
}
