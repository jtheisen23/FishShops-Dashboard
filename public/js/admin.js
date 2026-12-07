// Admin tab: manage who can see which locations and sections.

import { fmt, fmtStamp, h } from './util.js';

/** "12 min ago", "3 hr ago", "4 days ago", then the date; the exact Pacific time on hover. */
function ago(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return null;
  const min = Math.max(0, Math.round((now - t) / 60000));
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 60 * 24) return `${Math.round(min / 60)} hr ago`;
  if (min < 60 * 24 * 14) return `${Math.round(min / 1440)} day${Math.round(min / 1440) === 1 ? '' : 's'} ago`;
  return fmtStamp(iso, 'America/Los_Angeles').replace(/,? \d{1,2}:\d{2}.*$/, '');
}
function lastLoginCell(u) {
  if (!u.lastLogin && !u.lastSeen) return h('td', { class: 'text muted' }, 'Never');
  const exact = (iso) => fmtStamp(iso, 'America/Los_Angeles', { withZone: true });
  return h('td', { class: 'text', title: [u.lastLogin && `Signed in ${exact(u.lastLogin)}`, u.lastSeen && `Last active ${exact(u.lastSeen)}`].filter(Boolean).join('\n') },
    h('div', {}, u.lastLogin ? ago(u.lastLogin) : '—'),
    u.lastSeen ? h('div', { class: 'muted small' }, `active ${ago(u.lastSeen)}`) : null);
}

// Result of the last Cloudflare Access sign-in list update, shown after the page redraws.
let lastSync = null;

function syncNotice(r) {
  if (!r || r.status === 'off') return null;
  if (r.status === 'error') {
    return h('div', { class: 'notice error-notice' }, h('b', {}, 'Sign-in list not updated. '),
      `Cloudflare Access refused the change (${r.message}). People you added may not get a sign-in code until this is fixed.`);
  }
  const parts = [];
  if (r.added?.length) parts.push(`added ${r.added.join(', ')}`);
  if (r.removed?.length) parts.push(`removed ${r.removed.join(', ')}`);
  return h('div', { class: 'notice' }, h('b', {}, 'Sign-in list updated. '),
    `${r.count} people can request a sign-in code${parts.length ? `; ${parts.join('; ')}` : ''}.`);
}

const SECTION_LABELS = { sales: 'Sales', discounts: 'Discounts & comps', labor: 'Labor', items: 'Menu items', sevenshifts: '7shifts' };

export async function adminView(ctx) {
  const data = await ctx.api('/api/admin/users', null, { noQuery: true });
  const locName = new Map(data.locations.map((l) => [l.id, l.name]));
  const formHolder = h('div');

  const refresh = async (res) => {
    lastSync = res?.access || null;
    ctx.rerender();
  };
  const notice = syncNotice(lastSync);
  lastSync = null;
  const syncNow = async (e) => {
    e.target.disabled = true;
    try {
      lastSync = (await ctx.post('/api/admin/access-sync', {})).access;
    } catch (ex) {
      lastSync = { status: 'error', message: ex.message };
    }
    ctx.rerender();
  };

  const edit = (u) => {
    formHolder.replaceChildren(userForm(ctx, data, u, refresh, () => formHolder.replaceChildren()));
    formHolder.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const rows = data.users.map((u) =>
    h('tr', {},
      h('td', { class: 'text' }, h('div', {}, u.email), u.name ? h('div', { class: 'muted small' }, u.name) : null),
      lastLoginCell(u),
      h('td', { class: 'text' }, u.role === 'admin' ? 'Admin' : 'Viewer', u.active ? null : h('span', { class: 'pill' }, 'disabled')),
      h('td', { class: 'text' }, u.role === 'admin' || u.allLocations
        ? h('span', { class: 'pill on' }, 'All locations')
        : u.locations.length ? u.locations.map((l) => h('span', { class: 'pill on' }, locName.get(l) || l)) : h('span', { class: 'muted' }, 'None')),
      h('td', { class: 'text' }, Object.entries(SECTION_LABELS).map(([k, label]) =>
        h('span', { class: `pill ${u.role === 'admin' || u.sections[k] ? 'on' : ''}` }, u.role === 'admin' || u.sections[k] ? label : `no ${label.toLowerCase()}`))),
      h('td', {}, h('button', { class: 'btn', type: 'button', onclick: () => edit(u) }, 'Edit')),
    ));

  const audit = await ctx.api('/api/admin/audit', null, { noQuery: true });

  return h('div', { class: 'stack' },
    notice,
    h('div', { class: 'notice' },
      data.bootstrapAdmins.length ? `Always-admin (BOOTSTRAP_ADMINS): ${data.bootstrapAdmins.join(', ')}. ` : '',
      data.accessSync
        ? ['Adding, disabling or removing a user here also updates who Cloudflare sends sign-in codes to. ',
          h('button', { class: 'btn', type: 'button', onclick: syncNow }, 'Update sign-in list now')]
        : 'People must also be on the dashboard\u2019s Cloudflare Access policy, or they won\u2019t be sent a sign-in code.'),
    h('section', { class: 'card' },
      h('div', { class: 'card-head' },
        h('div', {}, h('h2', {}, 'Users & permissions'), h('div', { class: 'sub' }, 'Admins see everything and can manage users. Viewers see only the locations and sections ticked here.')),
        h('button', { class: 'btn primary', type: 'button', onclick: () => edit(null) }, 'Add user')),
      h('div', { class: 'table-wrap' },
        h('table', {},
          h('thead', {}, h('tr', {}, ['User', 'Last login', 'Role', 'Locations', 'Can see', ''].map((l) => h('th', { class: 'text' }, l)))),
          h('tbody', {}, rows.length ? rows : h('tr', {}, h('td', { class: 'text', colspan: 6 }, 'No users yet — add one.')))))),
    formHolder,
    await groupsCard(ctx),
    h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('div', {}, h('h2', {}, 'Recent changes'))),
      audit.entries.length
        ? h('div', { class: 'table-wrap' }, h('table', {},
            h('thead', {}, h('tr', {}, ['When (UTC)', 'By', 'Action', 'Detail'].map((l) => h('th', { class: 'text' }, l)))),
            h('tbody', {}, audit.entries.slice(0, 50).map((e) => h('tr', {},
              h('td', { class: 'text' }, e.at), h('td', { class: 'text' }, e.actor), h('td', { class: 'text' }, e.action),
              h('td', { class: 'text small muted', style: { whiteSpace: 'normal' } }, e.detail))))))
        : h('div', { class: 'muted' }, 'No changes yet.')),
  );
}

function userForm(ctx, data, u, onSaved, onCancel) {
  const isNew = !u;
  u = u || { email: '', name: '', role: 'viewer', active: true, allLocations: false, locations: [], sections: { sales: true, discounts: false, labor: false, items: true, sevenshifts: false } };
  const err = h('div', { class: 'error', style: { padding: '8px 0', textAlign: 'left' } });

  const email = h('input', { type: 'email', value: u.email, required: true, disabled: !isNew, placeholder: 'name@example.com' });
  const name = h('input', { type: 'text', value: u.name, placeholder: 'Optional' });
  const role = h('select', {}, h('option', { value: 'viewer', selected: u.role !== 'admin' }, 'Viewer'), h('option', { value: 'admin', selected: u.role === 'admin' }, 'Admin'));
  const active = h('input', { type: 'checkbox', checked: u.active });
  const all = h('input', { type: 'checkbox', checked: u.allLocations });
  const locBoxes = data.locations.map((l) => ({ id: l.id, box: h('input', { type: 'checkbox', checked: u.locations.includes(l.id) }), name: l.name }));
  const secBoxes = Object.entries(SECTION_LABELS).map(([k, label]) => ({ k, label, box: h('input', { type: 'checkbox', checked: !!u.sections[k] }) }));

  const sync = () => {
    const admin = role.value === 'admin';
    all.disabled = admin;
    for (const l of locBoxes) l.box.disabled = admin || all.checked;
    for (const s of secBoxes) s.box.disabled = admin;
  };
  role.addEventListener('change', sync);
  all.addEventListener('change', sync);
  sync();

  const save = async (e) => {
    e.preventDefault();
    err.textContent = '';
    try {
      const res = await ctx.post('/api/admin/users', {
        email: email.value,
        name: name.value,
        role: role.value,
        active: active.checked,
        allLocations: all.checked,
        locations: locBoxes.filter((l) => l.box.checked).map((l) => l.id),
        sections: Object.fromEntries(secBoxes.map((s) => [s.k, s.box.checked])),
      });
      onSaved(res);
    } catch (ex) {
      err.textContent = ex.message;
    }
  };
  const remove = async () => {
    if (!confirm(`Remove ${u.email}? They will lose access immediately.`)) return;
    try {
      onSaved(await ctx.del(`/api/admin/users?email=${encodeURIComponent(u.email)}`));
    } catch (ex) {
      err.textContent = ex.message;
    }
  };

  const field = (label, control) => h('label', { class: 'field' }, h('span', {}, label), control);
  return h('form', { class: 'card', onsubmit: save },
    h('div', { class: 'card-head' }, h('h2', {}, isNew ? 'Add user' : `Edit ${u.email}`)),
    h('div', { class: 'form-grid' },
      field('Email (must match their sign-in)', email),
      field('Name', name),
      field('Role', role),
      h('div', { class: 'field' }, h('span', {}, 'Status'), h('label', { class: 'checks' }, h('label', {}, active, 'Active')))),
    h('div', { class: 'field', style: { marginTop: '14px' } },
      h('span', {}, 'Locations'),
      h('div', { class: 'checks' },
        h('label', {}, all, h('b', {}, 'All locations (including new ones)')),
        locBoxes.map((l) => h('label', {}, l.box, l.name)))),
    h('div', { class: 'field', style: { marginTop: '14px' } },
      h('span', {}, 'Sections'),
      h('div', { class: 'checks' }, secBoxes.map((s) => h('label', {}, s.box, s.label)))),
    err,
    h('div', { class: 'card-tools', style: { marginTop: '8px' } },
      h('button', { class: 'btn primary', type: 'submit' }, 'Save'),
      h('button', { class: 'btn', type: 'button', onclick: onCancel }, 'Cancel'),
      isNew ? null : h('button', { class: 'btn danger', type: 'button', onclick: remove }, 'Remove user')),
  );
}

// ---------------------------------------------------------------------------
// Category groups: merge Toast labels into reporting groups
// ---------------------------------------------------------------------------
const GROUP_DIMENSIONS = [
  ['sales_category', 'Sales categories'],
  ['dining_option', 'Dining options'],
  ['revenue_center', 'Revenue centers'],
  ['discount', 'Discounts'],
  ['labor_job', 'Labor jobs'],
];
let groupsDimension = 'sales_category';

async function groupsCard(ctx) {
  const body = h('div');
  const status = h('span', { class: 'muted small', role: 'status' });
  let loads = 0;

  const load = async () => {
    // Each table and its Save button stay tied to the dimension they were
    // loaded for, and a response overtaken by a newer tab click is dropped,
    // so one dimension's names are never saved over another's groups.
    const dimension = groupsDimension;
    const seq = ++loads;
    const data = await ctx.api(`/api/admin/groups?dimension=${dimension}`, null, { noQuery: true });
    if (seq !== loads) return;
    const inputs = data.labels.map((l) => ({
      label: l.label,
      // No <datalist>: rebuilding its popup on each keystroke made typing lag.
      input: h('input', { type: 'text', value: l.group_name || '', placeholder: 'Keep as is', autocomplete: 'off', style: { width: '100%', maxWidth: '340px' }, 'aria-label': `Group for ${l.label}`, maxlength: 60 }),
      net: l.net_sales,
      lastSeen: l.last_seen,
    }));

    // Existing group names as buttons that fill the last box you clicked into.
    // Refreshed only when a box loses focus, never while typing.
    let lastFocused = null;
    const chips = h('div', { class: 'chips', style: { margin: '4px 0 10px' } });
    // Labor jobs also offer the 7shifts roles, so jobs can be filed under them.
    const suggestions = data.suggestions || [];
    const refreshChips = () => {
      const names = [...new Set([...suggestions, ...inputs.map((i) => i.input.value.trim()).filter(Boolean)])].sort();
      chips.replaceChildren(
        ...(names.length ? [h('span', { class: 'muted small', style: { alignSelf: 'center' } }, suggestions.length ? 'Groups and 7shifts roles:' : 'Existing groups:')] : []),
        ...names.map((n) => h('button', {
          type: 'button',
          class: 'chip',
          title: 'Fill the selected row with this group',
          // mousedown keeps focus on the box instead of moving it to the button
          onmousedown: (e) => e.preventDefault(),
          onclick: () => {
            const target = lastFocused || inputs.find((i) => !i.input.value.trim())?.input;
            if (!target) return;
            target.value = n;
            target.focus();
          },
        }, n)),
      );
    };
    for (const i of inputs) {
      i.input.addEventListener('focus', () => { lastFocused = i.input; });
      i.input.addEventListener('change', refreshChips);
    }
    refreshChips();

    const save = async () => {
      status.textContent = 'Saving…';
      try {
        const res = await ctx.post('/api/admin/groups', {
          dimension,
          mappings: inputs.map((i) => ({ label: i.label, group: i.input.value })),
        });
        status.textContent = `Saved ${res.saved} grouping${res.saved === 1 ? '' : 's'}. Reports use them right away.`;
      } catch (err) {
        status.textContent = err.message;
      }
    };

    body.replaceChildren(
      chips,
      inputs.length
        ? h('div', { class: 'table-wrap' },
            h('table', {},
              h('thead', {}, h('tr', {},
                h('th', { class: 'text' }, 'Toast name'),
                h('th', {}, dimension === 'discount' ? 'Discounts, last 12 months' : dimension === 'labor_job' ? 'Labor $, last 12 months' : 'Net sales, last 12 months'),
                h('th', { class: 'text' }, 'Group as'))),
              h('tbody', {}, inputs.map((i) => h('tr', {},
                h('td', { class: 'text' }, i.label),
                h('td', {}, fmt.money(i.net)),
                h('td', { class: 'text' }, i.input))))))
        : h('div', { class: 'muted' }, 'No data for the last 12 months yet.'),
      h('div', { class: 'card-tools', style: { marginTop: '12px' } },
        h('button', {
          class: 'btn primary',
          type: 'button',
          // mousedown keeps focus in the box: blurring it refreshes the chips,
          // which can push this button down mid-click so the click misses
          onmousedown: (e) => e.preventDefault(),
          onclick: save,
          disabled: !inputs.length,
        }, 'Save groups'),
        status),
    );
  };

  const buttons = GROUP_DIMENSIONS.map(([key, label]) =>
    h('button', {
      type: 'button',
      'aria-pressed': String(key === groupsDimension),
      onclick: async () => {
        groupsDimension = key;
        buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(GROUP_DIMENSIONS[i][0] === key)));
        status.textContent = '';
        await load();
      },
    }, label));

  await load();
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', {},
        h('h2', {}, 'Category groups'),
        h('div', { class: 'sub' }, 'Combine Toast names into one reporting group — e.g. type "Beer" next to Draft, Draft Beer and HH Draft, or "Manager Comps" next to each manager comp discount. Labor jobs: file each Toast job under a 7shifts role (e.g. Line Cook, Prep Cook and Dishwasher under "Kitchen") so the Labor and 7shifts tabs compare like with like. Leave blank to keep a name as is. Applies to all dates instantly; Toast data is not changed.')),
      h('div', { class: 'seg', role: 'group' }, buttons)),
    body);
}
