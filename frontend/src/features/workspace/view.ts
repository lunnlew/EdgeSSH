import { connectionPanelTemplate } from './connection-panel-view';
import { workspaceMainTemplate } from './workspace-main-view';
import { processKillDialogTemplate } from '../processes/view';

export function workspaceTemplate(): string {
  return `<div id="app-shell" class="app-shell">
${connectionPanelTemplate()}

${workspaceMainTemplate()}
</div>


${processKillDialogTemplate()}`;
}
