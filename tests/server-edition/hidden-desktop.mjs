// Only imported by the desktop test processes, before the product entry.
// Track the product's show/hide requests separately from OS visibility.
import assert from 'node:assert/strict';
import { app } from 'electron';

const shown = new WeakSet();
app.on('browser-window-created', (_event, win) => {
  win.setFocusable(false);
  win.webContents.setBackgroundThrottling(false);
  win.show = win.showInactive = () => { shown.add(win); };
  win.focus = () => {};
  const hide = win.hide.bind(win);
  win.hide = () => {
    shown.delete(win);
    hide();
  };
  const unexpected = () => {
    console.error('A background test window became visible or took focus.');
    app.exit(1);
  };
  win.on('show', unexpected);
  win.on('focus', unexpected);
  if (win.isVisible() || win.isFocused()) unexpected();
});

export function requestedVisible(win) {
  assert.equal(win.isVisible(), false);
  assert.equal(win.isFocused(), false);
  return shown.has(win);
}
