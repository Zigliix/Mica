import { graphemes } from './tui-layout.js';

export function createPromptEditor() {
  const history = [];
  let text = '', caret = 0, index, draft = '';
  return {
    get text() { return text; },
    get caret() { return caret; },
    set(value) { text = value; caret = text.length; },
    insert(value) {
      if (text.length + value.length > 65536) return false;
      text = text.slice(0, caret) + value + text.slice(caret);
      caret += value.length;
      return true;
    },
    remember(value) { history.push(value); index = undefined; },
    recall(delta) {
      if (!history.length) return undefined;
      if (index === undefined) { draft = text; index = history.length; }
      index = Math.max(0, Math.min(history.length, index + delta));
      return history[index] ?? draft;
    },
    edit(name) {
      const left = () => graphemes(text.slice(0, caret)).at(-1)?.length ?? 0;
      const right = () => graphemes(text.slice(caret))[0]?.length ?? 0;
      if (name === 'left') caret -= left();
      else if (name === 'right') caret += right();
      else if (name === 'home') caret = 0;
      else if (name === 'end') caret = text.length;
      else if (name === 'backspace') { const start = caret - left(); text = text.slice(0, start) + text.slice(caret); caret = start; }
      else if (name === 'delete') text = text.slice(0, caret) + text.slice(caret + right());
      else return false;
      return true;
    },
  };
}

// Readline emits the CSI prefix and then one keypress per mouse field.
// Consume clicks and releases too so coordinates never reach the input field.
export function createMouseHandler(scrollBy) {
  let mouseReport;
  return sequence => {
    if (sequence === '\x1b[<' || sequence === '\x1b[M') {
      mouseReport = { sgr: sequence === '\x1b[<', data: '' };
      return true;
    }
    if (!mouseReport) return false;
    const report = mouseReport;
    mouseReport = undefined;
    if (!sequence || sequence.length !== 1) return false;
    report.data += sequence;
    let button;
    if (report.sgr) {
      if (/^[0-9;]{1,24}$/.test(report.data)) mouseReport = report;
      const match = /^(\d+);\d+;\d+M$/.exec(report.data);
      if (!match) return true;
      button = Number(match[1]);
    } else {
      if (report.data.length < 3) { mouseReport = report; return true; }
      button = report.data.charCodeAt(0) - 32;
    }
    const wheel = button & ~28; // Ignore Shift, Alt and Ctrl modifiers.
    if (wheel === 64 || wheel === 65) scrollBy(wheel === 64 ? -3 : 3);
    return true;
  };
}
