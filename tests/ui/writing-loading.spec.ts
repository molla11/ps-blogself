import { test, expect, Page } from '@playwright/test';
import { openWebview } from './webview';

const plan = { title: '풀이', summary: '풀이 설명', start: 0, end: 0, steps: [] };
const base = {
    type: 'model', filePath: '/work/solve.cpp', fileName: 'solve.cpp',
    editable: true, editToken: 'window-a', plan, instructions: '', title: '', markdown: '',
    count: 1, times: [1], revision: 1, pending: true, running: true,
    pendingId: 'write-1', pendingKind: 'write_blog', progress: 10,
    status: '', error: '', candidate: false, versions: [],
};
async function update(page: Page, patch: Record<string, unknown> = {}) {
    await page.evaluate(data => window.dispatchEvent(new MessageEvent('message', { data })), { ...base, ...patch });
}

test('writing streams and can be cancelled without a duplicate webview progress notice', async ({ page }) => {
    await openWebview(page);
    await update(page);
    await expect(page.locator('#generation-loading')).toHaveCount(0);
    await expect(page.locator('#progress-box')).toBeHidden();
    await expect(page.locator('#article-view')).toBeVisible();
    await expect(page.locator('#article-title')).toHaveJSProperty('readOnly', true);
    await expect(page.locator('.prose-editor')).toHaveAttribute('contenteditable', 'false');
    await update(page, { progress: 60, streamMarkdown: '먼저 도착한 본문' });
    await expect(page.locator('.prose-editor')).toContainText('먼저 도착한 본문');
    await expect(page.locator('#progress-box')).toBeHidden();
    await page.getByRole('button', { name: '글 작성 취소' }).click();
    expect(await page.evaluate(() => (window as any).__messages.at(-1).type)).toBe('cancel');
    await update(page, { pending: false, running: false, status: '작업을 취소했습니다.' });
    await expect(page.locator('#plan-view')).toBeVisible();
    await expect(page.locator('.prose-editor')).not.toContainText('먼저 도착한 본문');
});

test('preparation and retry leave the webview notice hidden while a failed memo exposes its actions', async ({ page }) => {
    await openWebview(page);
    const preparing = { plan: undefined, pendingKind: 'prepare_blog', pendingId: 'prepare-1' };
    await update(page, preparing);
    await expect(page.locator('#progress-box')).toBeHidden();
    await expect(page.locator('#generation-loading')).toHaveCount(0);
    await expect(page.locator('.skeleton')).toHaveCount(0);
    await update(page, { ...preparing, running: false, error: '연결에 실패했습니다.' });
    await expect(page.getByRole('button', { name: '메모 생성', exact: true })).toBeEnabled();
    await update(page, preparing);
    await expect(page.locator('#progress-box')).toBeHidden();
    await update(page, { pending: false, running: false });
    await expect(page.locator('#progress-box')).toBeHidden();
    await expect(page.locator('#plan-content')).toBeVisible();
});

test('a narrow editor keeps summaries editable during generation', async ({ page }) => {
    await page.setViewportSize({ width: 340, height: 650 });
    await openWebview(page);
    await update(page);
    await page.locator('#plan-tab').click();
    await page.locator('#summary').fill('생성 중에 고친 설명');
    await update(page, { progress: 80 });
    await expect(page.locator('#summary')).toHaveValue('생성 중에 고친 설명');
    await expect(page.locator('#plan-view')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('native retry applies to the current failed draft and keeps unsaved edits', async ({ page }) => {
    await openWebview(page);
    const failure = { running: false, error: '입력 보안 검사를 완료하지 못했습니다.', errorId: 'error-a' };
    await update(page, failure);
    await expect(page.getByText(failure.error)).toHaveCount(0);
    await expect(page.getByRole('button', { name: '크레딧 충전' })).toHaveCount(0);
    await page.locator('#summary').fill('유지할 풀이 설명');
    const retry = async (patch: Record<string, unknown> = {}) => {
        await page.evaluate(data => window.dispatchEvent(new MessageEvent('message', { data })), {
            type: 'retryWriting', action: 'retry', errorId: 'error-a', editToken: 'window-a', pendingId: 'write-1', ...patch,
        });
    };
    const retries = () => page.evaluate(() => (window as any).__messages.filter((m: any) => m.type === 'retry'));
    await retry({ errorId: 'old-error' });
    await retry({ editToken: 'other-window' });
    await retry({ pendingId: 'old-job' });
    expect(await retries()).toHaveLength(0);
    await retry();
    expect(await retries()).toMatchObject([{ errorId: 'error-a', fields: { plan: { summary: '유지할 풀이 설명' } } }]);
    await retry({ action: 'discardPending' });
    expect(await page.evaluate(() => (window as any).__messages.at(-1).type)).toBe('discardPending');
    await update(page, { ...failure, editable: false });
    await retry();
    await expect(page.locator('#generate-btn')).toBeDisabled();
    await update(page, { ...failure, backendEnabled: false });
    await retry();
    expect(await retries()).toHaveLength(1);
});

test('memo text appears inside cards as JSON arrives and only the completed plan becomes editable', async ({ page }) => {
    await openWebview(page);
    const preparing = { plan: undefined, pendingKind: 'prepare_blog', pendingId: 'memo-1' };
    const prefix = '{"title":"풀이","summary":"첫 줄\\n둘째","steps":[{"title":"경계","body":"<img> ';
    await update(page, { ...preparing, streamMemo: '{"title":"풀' }); // Reconnect with the latest prefix.
    const preview = page.locator('#memo-stream');
    await expect(preview.getByRole('heading', { name: '풀', exact: true })).toBeVisible();
    const publish = (requestId: string, text: string) => page.evaluate(data => {
        window.dispatchEvent(new MessageEvent('message', { data }));
    }, { type: 'memoStream', requestId, text });
    await publish('memo-1', prefix + '한');
    await expect(preview.locator('.step p')).toHaveText('<img> 한');
    await expect(preview.locator('img, input, textarea')).toHaveCount(0);
    await publish('old-job', '{"title":"지난 요청"');
    await expect(preview.locator('.step p')).toHaveText('<img> 한');
    await publish('memo-1', prefix + '한글"},{"title":"다음","body":"두 번째');
    await expect(preview.locator('.step p')).toHaveText(['<img> 한글', '두 번째']);
    expect(await page.evaluate(() => (window as any).__saved.fields)).toEqual({});
    await update(page, { pending: false, running: false, plan });
    await expect(preview).toBeHidden();
    await expect(page.locator('#summary')).toBeEditable();
    await expect(page.locator('#summary')).toHaveValue(plan.summary);
});

test('manual regeneration replaces the cards at the first SSE chunk and recovers the saved memo on interruption', async ({ page }) => {
    await openWebview(page);
    const pending = { pendingKind: 'prepare_blog', pendingId: 'regen', replacingMemos: true };
    await update(page, pending);
    const saved = page.locator('#plan-content'), preview = page.locator('#memo-stream');
    await expect(saved).toBeVisible();
    await expect(preview).toBeHidden();
    const stream = (text: string) => page.evaluate(text => window.dispatchEvent(new MessageEvent('message', {
        data: { type: 'memoStream', requestId: 'regen', text },
    })), text);
    await stream('{');
    await expect(saved).toBeHidden();
    await expect(preview).toBeVisible();
    await stream('{"summary":"새 풀이');
    await expect(preview).toContainText('새 풀이');
    await update(page, { ...pending, running: false, error: '연결 실패' });
    await expect(preview).toBeHidden();
    await expect(saved).toBeVisible();
    await expect(page.locator('#summary')).toHaveValue(plan.summary);
});

test('background memo previews preserve focused edits and disappear after a failure or cancellation', async ({ page }) => {
    await openWebview(page);
    const background = { pendingKind: 'prepare_blog', updatingMemos: true, appendingMemos: true };
    await update(page, background);
    await page.locator('#summary').fill('직접 고친 설명');
    const partial = '{"steps":[{"body":"추가 설명';
    await update(page, { ...background, streamMemo: partial });
    await expect(page.locator('#plan-content + #memo-stream')).toContainText('추가 설명');
    await expect(page.locator('#summary')).toBeFocused();
    await expect(page.locator('#summary')).toHaveValue('직접 고친 설명');
    for (const terminal of [{ error: '연결 실패', running: false }, { pending: false, running: false }]) {
        await update(page, { ...background, streamMemo: partial, ...terminal });
        await expect(page.locator('#memo-stream')).toBeHidden();
        await expect(page.locator('#summary')).toHaveValue('직접 고친 설명');
    }
    const fields = await page.evaluate(() => (window as any).__saved.fields);
    expect(JSON.stringify(fields)).not.toContain('추가 설명');
});
