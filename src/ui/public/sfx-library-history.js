const endpoint = '/api/sfx/library-history';
const fields = '#library-path, #music-library-path, #reanalyze-library-path, #reanalyze-music-library-path, input.library-path-extra, input.preference-path';
const clean = value => value.trim().replace(/^"(.*)"$/, '$1').replaceAll('/', '\\');
const fullPath = value => /^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+)/i.test(clean(value));

export function installLibraryHistory() {
  const list = document.createElement('div');
  list.id = 'library-history';
  list.hidden = true;
  list.setAttribute('role','listbox');
  list.setAttribute('aria-label','最近使用的素材库路径');
  document.body.append(list);
  let paths = [], matches = [], active = null, cursor = -1, dismissed = false;
  let pending = Promise.resolve();

  // A long-running generation may still be served by the previous backend.
  // Retain only unsynced choices in this browser until the local service updates.
  const storageKey = 'sfx-pending-library-history';
  const key = path => clean(path).toLowerCase().replace(/\\$/, '');
  function waiting() {
    try { return JSON.parse(localStorage.getItem(storageKey) || '[]').filter(p => typeof p === 'string' && fullPath(p)); }
    catch { return []; }
  }
  function store(values) {
    try {
      if (values.length) localStorage.setItem(storageKey,JSON.stringify(values));
      else localStorage.removeItem(storageKey);
    } catch { /* Browser storage is optional. */ }
  }
  async function request(change) {
    const response = await fetch(endpoint, change ? {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(change), keepalive:true
    } : {});
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('history');
    return (await response.json()).paths;
  }
  function refresh(change) {
    pending = pending.then(async () => {
      const result = await request(change);
      const local = waiting();
      if (result === null) {
        paths = local;
        if (change) {
          paths = local.filter(p => key(p) !== key(change.path));
          if (!change.forget) paths.unshift(change.path);
          store(paths);
        }
      } else {
        paths = result;
        for (const path of local.reverse()) {
          if (!change || key(change.path) !== key(path)) {
            const updated = await request({path});
            if (!updated) break;
            paths = updated;
          }
          store(waiting().filter(p => key(p) !== key(path)));
        }
      }
      if (active && !dismissed) render();
    }).catch(() => {
      if (change) console.warn('本机路径历史未能更新，仍可继续使用当前路径。');
    });
  }
  function hide() {
    list.hidden = true;
    cursor = -1;
    active?.setAttribute('aria-expanded','false');
    active?.removeAttribute('aria-activedescendant');
  }
  function place() {
    if (list.hidden || !active) return;
    const box = active.getBoundingClientRect();
    if (box.bottom < 0 || box.top > innerHeight || !box.width) return hide();
    const above = innerHeight - box.bottom < 210 && box.top > innerHeight - box.bottom;
    list.style.width = Math.min(innerWidth - 24, Math.max(360, box.width)) + 'px';
    list.style.left = Math.max(12, Math.min(box.left, innerWidth - list.offsetWidth - 12)) + 'px';
    list.style.maxHeight = Math.min(285, (above ? box.top : innerHeight - box.bottom) - 12) + 'px';
    list.style.top = above ? 'auto' : `${box.bottom + 4}px`;
    list.style.bottom = above ? `${innerHeight - box.top + 4}px` : 'auto';
  }
  function select(value) {
    const input = active;
    if (!input || input.disabled) return;
    input.value = value;
    input.dispatchEvent(new Event('input',{bubbles:true}));
    input.dispatchEvent(new Event('change',{bubbles:true}));
    dismissed = true;
    hide();
  }
  function render(showRecent = false) {
    const query = clean(active.value).toLowerCase();
    hide();
    if (dismissed || active.disabled || (!query && !showRecent)) return;
    const tokens = query.split(/\s+/);
    matches = paths.filter(path => tokens.every(token => path.toLowerCase().includes(token)));
    if (!matches.length) return;
    list.replaceChildren();
    matches.forEach((value,index) => {
      const row = document.createElement('div');
      row.id = `library-option-${index}`;
      row.setAttribute('role','option');
      row.setAttribute('aria-selected','false');
      row.onclick = () => select(value);
      const text = document.createElement('span');
      text.textContent = value;
      const forget = document.createElement('button');
      forget.type = 'button';
      forget.tabIndex = -1;
      forget.title = '从历史记录中移除';
      forget.setAttribute('aria-label', `从历史记录中移除 ${value}`);
      forget.textContent = '×';
      forget.onclick = event => {
        event.stopPropagation();
        refresh({path:value,forget:true});
      };
      row.append(text,forget);
      list.append(row);
    });
    active.setAttribute('aria-expanded','true');
    list.scrollTop = 0;
    list.hidden = false;
    place();
  }
  list.onmousedown = event => event.preventDefault();
  window.addEventListener('resize',place);
  document.addEventListener('scroll',place,true);
  document.addEventListener('focusin', ({target}) => {
    if (!target.matches(fields)) return;
    active = target;
    dismissed = false;
    active.autocomplete = 'off';
    active.setAttribute('role','combobox');
    active.setAttribute('aria-autocomplete','list');
    active.setAttribute('aria-controls',list.id);
    render();
    refresh();
  });
  document.addEventListener('focusout', ({target}) => {
    if (target === active) { hide(); active = null; }
  });
  document.addEventListener('change', ({target}) => {
    if (target.matches(fields) && fullPath(target.value)) refresh({path:clean(target.value)});
  });
  document.addEventListener('input', ({target}) => {
    if (target === active) { dismissed = false; render(); }
  });
  document.addEventListener('keydown', event => {
    if (event.target !== active || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!list.hidden && (cursor >= 0 || !fullPath(active.value))) select(matches[Math.max(cursor,0)]);
      else if (fullPath(active.value)) { dismissed = true; hide(); active.blur(); }
    } else if (event.key === 'Escape') {
      dismissed = true;
      hide();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      dismissed = false;
      if (list.hidden) render(true);
      if (list.hidden) return;
      if (cursor >= 0) list.children[cursor].setAttribute('aria-selected','false');
      cursor = event.key === 'ArrowDown' ? (cursor+1)%matches.length : (cursor<=0 ? matches.length : cursor)-1;
      const option = list.children[cursor];
      active.setAttribute('aria-activedescendant',option.id);
      option.setAttribute('aria-selected','true');
      option.scrollIntoView({block:'nearest'});
    }
  });
}
