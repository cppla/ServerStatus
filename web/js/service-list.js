(() => {
  'use strict';

  const views = new WeakMap();
  const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

  function element(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function milliseconds(row, target) {
    const value = row.readings?.[target]?.ms;
    return row.online && Number.isFinite(value) ? value : null;
  }

  function compare(a, b, sort, direction) {
    if (sort === 'name' || sort === 'regionName') {
      return direction * collator.compare(a[sort] || '', b[sort] || '');
    }
    const target = sort.slice('target:'.length);
    const left = milliseconds(a, target), right = milliseconds(b, target);
    if (left === null || right === null) return Number(left === null) - Number(right === null);
    return direction * (left - right);
  }

  function textCell(tag, className, text) {
    const cell = element(tag, className, text || '—');
    cell.title = cell.textContent;
    return cell;
  }

  function valueCell(row, target, bandFor) {
    const cell = element('td', 'sml-value');
    const reading = row.readings?.[target];
    const ms = milliseconds(row, target);
    if (ms === null) {
      cell.classList.add('sml-no-value');
      cell.textContent = row.online ? reading?.label || '未上报' : '离线';
      cell.title = cell.textContent;
    } else {
      const label = /^<\s*1\s*ms$/i.test(reading.label || '') ? '<1' : String(ms);
      if (row.hitTargets.has(target)) {
        cell.classList.add('sml-hit');
        cell.dataset.latencyBand = bandFor(ms);
        cell.title = '位于当前延迟范围';
      }
      const measure = element('span', 'sml-measure');
      measure.append(element('span', 'sml-number', label), element('small', 'sml-unit', ' ms'));
      cell.append(measure);
    }
    return cell;
  }

  function render(view) {
    const selected = view.buttons.has(view.sort) ? view.sort : 'name';
    const direction = selected === view.sort ? view.direction : 1;
    for (const [key, button] of view.buttons) {
      const cell = button.parentElement;
      const active = key === selected;
      if (active) cell.setAttribute('aria-sort', direction === 1 ? 'ascending' : 'descending');
      else cell.removeAttribute('aria-sort');
      button.lastChild.textContent = active ? (direction === 1 ? '↑' : '↓') : '↕';
      const next = active && direction === 1 ? '降序' : '升序';
      button.title = `按${button.firstChild.textContent}${next}排列`;
    }
    const fragment = document.createDocumentFragment();
    for (const row of [...view.rows].sort((a, b) => compare(a, b, selected, direction))) {
      const tr = element('tr');
      tr.dataset.key = row.id;
      const name = textCell('th', 'sml-name', row.name);
      name.scope = 'row';
      if (row.detail) {
        name.append(element('small', 'sml-host', row.detail));
        name.title = row.displayName;
      }
      tr.append(name, textCell('td', 'sml-region', row.regionName));
      for (const target of view.targets) tr.append(valueCell(row, target, view.bandFor));
      fragment.append(tr);
    }
    if (!view.rows.length) {
      const tr = element('tr');
      let message = view.targets.length
        ? '此延迟范围内没有匹配节点，可扩大范围或查看全部节点。'
        : '暂无服务监测读数';
      if (view.regionName) message = view.regionName + '在当前延迟范围内暂无匹配节点。';
      const cell = element('td', 'sml-empty', message);
      cell.colSpan = view.buttons.size;
      tr.append(cell);
      fragment.append(tr);
    }
    view.body.replaceChildren(fragment);
  }

  function headers(view, targets) {
    const previous = [...view.buttons].find(([, button]) => button === document.activeElement)?.[0];
    const columns = [['name', '节点'], ['regionName', '地区'], ...targets.map(name => ['target:' + name, name])];
    view.buttons.clear();
    const row = element('tr');
    for (const [key, label] of columns) {
      const cell = element('th', key === 'name' ? 'sml-name-head' : key === 'regionName' ? 'sml-region-head' : 'sml-reading-head');
      cell.scope = 'col';
      const button = element('button', 'sml-sort-button');
      const arrow = element('span', 'sml-sort-arrow');
      arrow.setAttribute('aria-hidden', 'true');
      button.type = 'button';
      button.append(element('span', 'sml-col-label', label), arrow);
      button.addEventListener('click', () => {
        const selected = view.buttons.has(view.sort) ? view.sort : 'name';
        const direction = selected === view.sort ? view.direction : 1;
        view.direction = selected === key ? -direction : 1;
        view.sort = key;
        render(view);
      });
      cell.append(button);
      row.append(cell);
      view.buttons.set(key, button);
    }
    view.head.replaceChildren(row);
    view.table.classList.toggle('sml-wide', targets.length > 2);
    if (previous) (view.buttons.get(previous) || view.buttons.get('name')).focus({preventScroll: true});
  }

  function draw(container, rows, targets, bandFor, regionName) {
    let view = views.get(container);
    if (!view) {
      const scroller = element('div', 'sml-scroll');
      const table = element('table', 'sml-table');
      table.setAttribute('aria-label', '节点与服务监测读数');
      scroller.append(table);
      container.replaceChildren(scroller);
      view = {table, head:table.createTHead(), body:table.createTBody(), buttons:new Map(), sort:'name', direction:1};
      views.set(container, view);
    }
    view.rows = rows;
    view.regionName = regionName;
    view.bandFor = bandFor;
    const columnsChanged = !view.targets || targets.length !== view.targets.length || targets.some((key, i) => key !== view.targets[i]);
    if (columnsChanged) {
      view.targets = [...targets];
      headers(view, targets);
    }
    render(view);
  }

  window.serviceList = {draw};
})();
