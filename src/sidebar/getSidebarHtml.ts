import { randomBytes } from 'crypto';
import * as vscode from 'vscode';
import sidebarHtml from './templates/sidebar.html';
import sidebarCss from './templates/sidebar.css';
import sidebarJs from './templates/sidebarScripts.webview.js';
import { exportControlsHtml, exportStyles } from '../webview/exportTemplate';

export function getSidebarHtml(webview: vscode.Webview, extensionUri: vscode.Uri, contest: boolean): string {
    const codiconsUri = webview.asWebviewUri(
        vscode.Uri.joinPath(extensionUri, 'media', 'codicons', 'codicon.css'),
    );

    const nonce = randomBytes(24).toString('base64');
    return sidebarHtml
        .replace('{{contestClass}}', contest ? 'contest-mode' : '')
        .replace(
            '{{csp}}',
            `default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource}; img-src ${webview.cspSource};`,
        )
        .replace('{{codiconsUri}}', codiconsUri.toString())
        .replace('{{exportControls}}', () => exportControlsHtml(webview, extensionUri))
        .replace('<!-- {{css}} -->', () => `<style nonce="${nonce}">\n${sidebarCss}\n${exportStyles}\n</style>`)
        .replace('{{js}}', () => `<script nonce="${nonce}">\n${sidebarJs}\n</script>`);
}
