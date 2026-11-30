import * as vscode from 'vscode';
import controls from './exportControls.html';
export { default as exportStyles } from './exportControls.css';

export function exportControlsHtml(webview: vscode.Webview, extensionUri: vscode.Uri) {
    const logo = vscode.Uri.joinPath(extensionUri, 'media', 'image', 'ghost-orb.png');
    return controls.replace('{{ghostLogoUri}}', () => webview.asWebviewUri(logo).toString());
}
