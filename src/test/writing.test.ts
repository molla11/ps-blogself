import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { FileHistory } from '../types';
import { changedSpan, computeDiff } from '../storage/utils';
import { articleRequestPlan } from '../writing/MemoOrigins';
import { DraftStore } from '../writing/DraftStore';
import { documentFromMarkdown } from '../writing/ArticleDocument';
import {
    newDraft,
    reconstructContents,
    sourceFor,
    preparationSource,
    appendMemoResult,
    mergeResult,
    validatePlan,
    articleVersionKey,
    previousArticleVersions,
    restoreMemoVersion,
} from '../writing/model';

const history: FileHistory = {
    id: 'history',
    filePath: '/workspace/solve.py',
    language: 'python',
    startedAt: 1,
    lastModified: 3,
    requestLogs: [],
    snapshots: [
        { timestamp: 1, content: 'print(1)', hash: 'a' },
        { timestamp: 2, diff: { start: 6, end: 7, newText: '2' }, hash: 'b' },
        { timestamp: 3, content: '', hash: 'c' },
    ],
};
const plan = {
    title: '풀이 기록',
    summary: '설명',
    start: 0,
    end: 1,
    steps: [{ title: '출력 변경', body: '값을 수정했다.', start: 0, end: 1 }],
};
test('legacy patches and empty snapshots reconstruct exactly; selected input excludes later changes', () => {
    assert.deepEqual(reconstructContents(history), ['print(1)', 'print(2)', '']);
    const selected = sourceFor(history, 1, 1);
    assert.equal(selected.initialCode, 'print(1)');
    assert.equal(selected.finalCode, 'print(2)');
    assert.deepEqual(
        selected.changes.map((c) => c.index),
        [1],
    );
    assert.ok(selected.changes[0].diff.includes('+print(2)'));
    assert.throws(() => sourceFor(history, 1, 9));
});
test('a model completion cannot overwrite a newer user explanation or article', () => {
    const draft = newDraft(history);
    draft.plan = structuredClone(plan);
    const startedAt = draft.revision;
    draft.plan.summary = '내가 고친 문장';
    draft.markdown = '편집 중인 글';
    draft.revision++;
    mergeResult(draft, { plan: { ...plan, summary: 'AI 새 설명' } }, startedAt);
    assert.equal(draft.plan.summary, '내가 고친 문장');
    assert.equal(draft.candidate?.plan?.summary, 'AI 새 설명');
    const memoDecision = draft.candidate?.decisionId;
    assert.ok(memoDecision);
    mergeResult(draft, { title: 'AI 제목', markdown: '새 글' }, startedAt);
    assert.notEqual(draft.candidate?.decisionId, memoDecision);
    assert.equal(draft.markdown, '편집 중인 글');
    mergeResult(draft, draft.candidate!, draft.revision);
    assert.equal(draft.markdown, '새 글');
    assert.equal(draft.articleVersions[0].markdown, '편집 중인 글');
});
test('author notices stay with the prepared memo, candidate and restored article version', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'psb-author-notices-'));
    const store = new DraftStore(directory);
    const draft = newDraft(history);
    const code = { source: 'code' as const, title: '경계값', detail: '빈 입력에서 멈춘다.', appliedFix: '빈 입력을 처리했다.' };
    const memo = { source: 'plan' as const, title: '시간 복잡도', detail: '이중 반복이다.', appliedFix: '' };
    try {
        mergeResult(draft, { plan, notices: [code] }, draft.revision);
        mergeResult(draft, { title: '첫 글', markdown: '원래 본문', notices: [memo] }, draft.revision);
        mergeResult(draft, { title: '새 글', markdown: '새 본문', notices: [null, code] as any }, -1);
        assert.deepEqual(draft.articleNotices, [memo]);
        await store.save(draft);
        const reopened = (await store.read(draft.filePath))!;
        assert.deepEqual(reopened.candidate?.notices, [code]);
        mergeResult(reopened, reopened.candidate!, reopened.revision);
        assert.deepEqual(reopened.planNotices, [code]);
        assert.deepEqual(reopened.articleNotices, [code]);
        const previous = reopened.articleVersions[0];
        assert.deepEqual(previous.notices, [memo]);
        mergeResult(reopened, previous, reopened.revision);
        assert.deepEqual(reopened.articleNotices, [memo]);
        mergeResult(reopened, { title: previous.title, markdown: previous.markdown }, reopened.revision);
        assert.deepEqual(reopened.articleNotices, []);
        mergeResult(reopened, { plan }, reopened.revision);
        assert.deepEqual(reopened.planNotices, []);
    } finally {
        await store.close();
        await rm(directory, { recursive: true, force: true });
    }
});
test('restoring a regenerated memo after reopening recovers edits, AI originals, and its source range', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'psb-memo-versions-'));
    const store = new DraftStore(directory);
    try {
        const draft = newDraft(history);
        mergeResult(draft, { plan }, draft.revision);
        draft.plan!.steps[0].body = '직접 보완한 설명';
        const original = articleRequestPlan(draft);
        const shorter = { ...history, snapshots: history.snapshots.slice(1) };
        mergeResult(draft, { history: shorter, plan: { ...plan, title: '다시 생성' } }, draft.revision);
        assert.equal(draft.candidate, undefined);
        await store.save(draft);
        const reopened = (await store.read(draft.filePath))!;
        restoreMemoVersion(reopened, reopened.memoArchive!.versions[0].id);
        assert.deepEqual(reopened.history, history);
        assert.deepEqual(articleRequestPlan(reopened), original);
        assert.equal(reopened.memoArchive!.versions[0].plan.title, '다시 생성');
        await store.save(reopened);
        const restored = (await store.read(draft.filePath))!;
        restoreMemoVersion(restored, restored.memoArchive!.versions[0].id);
        assert.deepEqual(restored.history, shorter);
        assert.equal(restored.plan!.title, '다시 생성');
    } finally {
        await store.close();
        await rm(directory, { recursive: true, force: true });
    }
});
test('identical articles and trailing whitespace differences do not create a version or rewrite the text', () => {
    const draft = newDraft(history);
    const original = { title: '풀이 기록', markdown: '첫 문장\n\n```python\n    print(1)\n```\n' };
    mergeResult(draft, original, draft.revision);
    for (const article of [
        original,
        { title: original.title + ' \t', markdown: '첫 문장  \r\n \t\r\n```python\r\n    print(1)\t\r\n```\r\n\r\n' },
        { ...original, markdown: original.markdown.trimEnd() },
    ]) {
        mergeResult(draft, article, draft.revision);
        assert.equal(draft.articleVersions.length, 0);
        assert.equal(draft.title, original.title);
        assert.equal(draft.markdown, original.markdown);
    }
});
test('title, words, paragraph boundaries and code indentation still distinguish versions', () => {
    const original = { title: '제목', markdown: '두 단어\n\n```py\n    print(1)\n```' };
    for (const changed of [
        { ...original, title: '새 제목' },
        { ...original, markdown: original.markdown.replace('두 단어', '두  단어') },
        { ...original, markdown: original.markdown.replace('\n\n', '\n') },
        { ...original, markdown: original.markdown.replace('    print', '  print') },
        { ...original, markdown: original.markdown.replace('1', '2') },
    ]) {
        const draft = newDraft(history);
        mergeResult(draft, original, draft.revision);
        mergeResult(draft, changed, draft.revision);
        assert.equal(draft.articleVersions.length, 1);
        assert.equal(draft.articleVersions[0].markdown, original.markdown);
        assert.equal(draft.markdown, changed.markdown);
    }
});
test('restoring or regenerating a saved article never accumulates duplicate versions', () => {
    const draft = newDraft(history);
    for (const markdown of ['A', 'B', 'A', 'B', 'A  ', 'C', 'B', 'C', 'C\n']) {
        mergeResult(draft, { title: '제목', markdown }, draft.revision);
        const keys = [draft, ...draft.articleVersions].map(articleVersionKey);
        assert.equal(new Set(keys).size, keys.length);
        assert.ok(draft.articleVersions.length <= 2);
    }
    assert.deepEqual(new Set(draft.articleVersions.map(v => v.markdown.trim())), new Set(['A', 'B']));
});
test('legacy duplicate versions are collapsed on reopen, keeping the latest timestamp and exact text', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'psb-version-test-'));
    const store = new DraftStore(directory);
    try {
        const draft = newDraft(history);
        Object.assign(draft, { title: '제목', markdown: '현재' });
        draft.articleVersions = [
            { title: '제목', markdown: '이전', at: 1 },
            { title: '제목', markdown: '현재  ', at: 2 },
            { title: '제목', markdown: '이전 \t', at: 3 },
        ];
        await store.save(draft);
        const loaded = await store.read(history.filePath);
        const versions = loaded!.articleVersions;
        assert.match(versions[0].publicationId!, /^legacy-/);
        assert.deepEqual(versions.map(({ title, markdown, at }) => ({ title, markdown, at })), [{ title: '제목', markdown: '이전 \t', at: 3 }]);
        assert.equal(loaded?.markdown, '현재');
    } finally {
        await store.close();
        await rm(directory, { recursive: true, force: true });
    }
});
test('the version limit retains the latest twenty distinct previous articles', () => {
    const draft = newDraft(history);
    for (let index = 0; index < 30; index++) {
        mergeResult(draft, { title: '제목', markdown: `본문 ${index}` }, draft.revision);
        mergeResult(draft, { title: '제목', markdown: `본문 ${index}  ` }, draft.revision);
    }
    assert.deepEqual(previousArticleVersions(draft).map(v => v.markdown),
        Array.from({ length: 20 }, (_, index) => `본문 ${index + 9}`));
});
test('plans reject nonexistent ranges and malformed inputs without changing a draft', () => {
    assert.deepEqual(validatePlan(plan, 3), plan);
    assert.throws(() => validatePlan({ ...plan, end: 10 }, 3));
    assert.throws(() => validatePlan({ ...plan, steps: [{ ...plan.steps[0], start: -1 }] }, 3));
    assert.throws(() => validatePlan({ ...plan, title: '' }, 3));
});
test('durable drafts preserve edits, original history and pending jobs across reopening', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'psb-draft-test-'));
    try {
        const store = new DraftStore(directory),
            draft = newDraft(history);
        draft.plan = structuredClone(plan);
        draft.pending = {
            request: {
                requestId: 'persisted-request',
                kind: 'prepare_blog',
                source: sourceFor(history),
                instructions: '',
            },
            apiUrl: 'http://localhost:4000/api',
            baseRevision: 0,
        };
        const first = store.save(draft);
        draft.instructions = '새 입력';
        draft.revision++;
        const second = store.save(draft);
        await Promise.all([first, second]);
        const restored = await new DraftStore(directory).read(history.filePath);
        assert.equal(restored?.instructions, '새 입력');
        assert.equal(restored?.pending?.request.requestId, 'persisted-request');
        assert.deepEqual(restored?.history, history);
        assert.equal(await store.read('/different/file'), undefined);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
test('small and multilingual character edits round-trip, including deletions and surrogate pairs', () => {
    for (const [before, after] of [
        ['abc', 'axc'],
        ['풀이🙂입니다', '풀이🚀입니다'],
        ['erase this', ''],
        ['a'.repeat(200), 'a'.repeat(200) + 'b'.repeat(101)],
    ]) {
        const patch = changedSpan(before, after);
        assert.ok(patch);
        assert.equal(before.slice(0, patch.start) + patch.newText + before.slice(patch.end), after);
    }
    assert.equal(computeDiff('', '가'.repeat(200)), null);
});

test('preparation bounds long histories while preserving absolute range indices', () => {
    const long = {
        ...history,
        snapshots: Array.from({ length: 600 }, (_, index) => ({
            timestamp: index + 1,
            content: 'print(' + index + ')',
            hash: String(index),
        })),
    };
    const source = preparationSource(long);
    assert.equal(source.changes.length, 400);
    assert.equal(source.changes[0].index, 200);
    assert.equal(source.initialCode, 'print(199)');
    assert.equal(source.finalCode, 'print(599)');
    assert.equal(long.snapshots.length, 600);
});
test('draft editing permits a temporarily empty title and preserves explanations outside a narrowed range', () => {
    const narrowed = { ...plan, title: '', start: 1, end: 1 };
    assert.equal(validatePlan(narrowed, 3, true).steps[0].body, plan.steps[0].body);
});


test('reopening integrated drafts separates the title in drafts, versions and pending candidates', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'psb-title-migration-'));
    const store = new DraftStore(directory);
    try {
        const oldArticle = (title: string, body: string) => ({ title, markdown: '---\n\n' + body,
            document: { ...documentFromMarkdown(`# ${title}\n\n---\n\n${body}`), titleInDocument: true as const } });
        const draft = { ...newDraft(history), ...oldArticle('현재 제목', '현재 본문') };
        draft.articleVersions = [{ ...oldArticle('이전 제목', '이전 본문'), at: 1 }];
        draft.candidate = oldArticle('새 제목', '새 본문');
        await store.save(draft);
        const restored = (await store.read(history.filePath))!;
        assert.ok(restored.candidate?.decisionId);
        assert.equal((await store.read(history.filePath))?.candidate?.decisionId, restored.candidate.decisionId);
        for (const [article, title, body] of [[restored, '현재 제목', '현재 본문'], [restored.articleVersions[0], '이전 제목', '이전 본문'], [restored.candidate!, '새 제목', '새 본문']] as const) {
            assert.equal(article.title, title);
            assert.equal(article.markdown, body);
            assert.equal(article.document?.titleInDocument, undefined);
            assert.equal(article.document?.root.children?.length, 1);
            assert.equal(article.document?.root.children?.[0].type, 'paragraph');
        }
        await store.save(restored);
        assert.deepEqual(await store.read(history.filePath), restored);
    } finally {
        await store.close();
        await rm(directory, { recursive: true, force: true });
    }
});

test('article requests identify only changed memo text after insertion, deletion, narrowing and reopening', async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'psb-memo-originals-'));
    const store = new DraftStore(dir);
    t.after(async () => { await store.close(); await rm(dir, { recursive: true, force: true }); });
    const draft = newDraft(history);
    const step = { ...plan.steps[0], start: 1, end: 2 };
    mergeResult(draft, { plan: { ...plan, end: 2, steps: [
        { ...step, start: 0, end: 0 }, step, { ...step, body: '마지막 원문' },
    ] } }, draft.revision);
    assert.deepEqual(articleRequestPlan(draft)?.edits, []);
    const edited = draft.plan!;
    edited.title = '새 제목';
    edited.summary = '잠깐 편집한 문장';
    edited.summary = plan.summary;
    edited.steps[0].body = '선택 범위 밖 수정';
    edited.steps.splice(1, 1, { title: '', body: '내가 새로 쓴 메모', start: 1, end: 1 });
    edited.steps[2].body += ' 사용자가 덧붙인 주장';
    edited.start = 1;
    await store.save(draft);
    const outgoing = articleRequestPlan((await store.read(history.filePath))!)!;
    assert.deepEqual(outgoing.edits, [
        { field: 'title', aiText: plan.title },
        { field: 'steps[0].body', aiText: '' },
        { field: 'steps[1].body', aiText: '마지막 원문' },
    ]);
    assert.equal(outgoing.steps.length, 2);
    assert.ok(outgoing.steps.every(step => !Object.hasOwn(step, 'aiStepId')));
    assert.equal(outgoing.steps[1].body, '마지막 원문 사용자가 덧붙인 주장');
});

test('an appended batch keeps originals across remapped snapshots and replaces them only on candidate acceptance', () => {
    const draft = newDraft(history);
    mergeResult(draft, { plan: { ...plan, start: 1, end: 2, steps: [{ ...plan.steps[0], start: 1, end: 2 }] } }, draft.revision);
    draft.plan!.steps[0].body = '고친 메모';
    const extended = { ...history, snapshots: [...history.snapshots.slice(1), { content: 'print(3)', hash: 'd', timestamp: 4 }] };
    const tail = { title: '다음 단계', summary: '새 결과', start: 2, end: 2, steps: [] };
    assert.ok(appendMemoResult(draft, extended, tail));
    assert.deepEqual(articleRequestPlan(draft)!.edits, [{ field: 'steps[0].body', aiText: plan.steps[0].body }]);
    draft.plan!.steps[1].title += ' 수정';
    mergeResult(draft, { plan: tail }, -1);
    assert.deepEqual(articleRequestPlan(draft)!.edits, [
        { field: 'steps[0].body', aiText: plan.steps[0].body }, { field: 'steps[1].title', aiText: tail.title },
    ]);
    mergeResult(draft, draft.candidate!, draft.revision);
    assert.deepEqual(articleRequestPlan(draft)!.edits, []);
    const legacy = newDraft(history);
    legacy.plan = plan;
    assert.equal(Object.hasOwn(articleRequestPlan(legacy)!, 'edits'), false);
});
