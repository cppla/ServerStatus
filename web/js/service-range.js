(() => {
  'use strict';

  const first = 0, maxExact = 300, last = maxExact + 1;
  const step = 5, bucketCount = maxExact / step + 2;
  const namespace = 'http://www.w3.org/2000/svg';
  let sequence = 0;

  const bands = [
    { id: 'deep-green', max: 10, label: '≤10', description: '小于或等于 10 ms' },
    { id: 'green', max: 50, label: '10–50', description: '大于 10，至 50 ms' },
    { id: 'lime', max: 100, label: '50–100', description: '大于 50，至 100 ms' },
    { id: 'amber', max: 200, label: '100–200', description: '大于 100，至 200 ms' },
    { id: 'ochre', max: Infinity, label: '>200', description: '大于 200 ms' }
  ];
  function bandFor(ms) {
    return Number.isFinite(ms) ? bands.find(band => ms <= band.max).id : 'none';
  }

  function limit(value, lower, upper) {
    return Math.max(lower, Math.min(upper, Math.round(value)));
  }

  // Only the slider position is capped. Map and list statistics keep the reported latency.
  function sliderPosition(ms) {
    if (!Number.isFinite(ms) || ms < 0) return NaN;
    if (ms < 1) return first;
    return ms > maxExact ? last : ms;
  }

  function bucketIndex(position) {
    return position === last ? bucketCount - 1 : Math.ceil(position / step);
  }

  function boundText(value) {
    if (value === first) return '小于 1 毫秒';
    if (value === last) return `大于 ${maxExact} 毫秒`;
    return `${value} 毫秒`;
  }

  function rangeText(low, high) {
    if (low === first && high === last) return '全部延迟';
    if (high === first) return '<1 ms';
    if (low === last) return `>${maxExact} ms`;
    if (low === first) return `≤${high} ms`;
    if (high === last) return `≥${low} ms`;
    return low === high ? `${low} ms` : `${low} – ${high} ms`;
  }

  function svgNode(tag, attrs) {
    const node = document.createElementNS(namespace, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
  }

  function histogram(svg) {
    // Reserve half a bin for each open end, keeping interior bands aligned with the rail.
    const edges = [first, step / 2];
    for (let ms = step; ms < maxExact; ms += step) edges.push(ms);
    edges.push(last - step / 2, last);
    const bins = edges.slice(0, -1).map((left, i) => {
      const width = edges[i + 1] - left;
      const attrs = {x: left + width * .1, width: width * .8, y: 40, height: 0, rx: .4, ry: .8};
      const group = svgNode('g', {'data-bucket': i});
      const title = svgNode('title', {});
      const all = svgNode('rect', {...attrs, class: 'smr-all'});
      const selected = svgNode('rect', {...attrs, 'data-latency-band': bandFor(i * step), fill: 'var(--lat-color)'});
      group.append(title, all, selected);
      svg.append(group);
      const start = (i - 1) * step + 1;
      const label = i === 0 ? '<1' : i === bucketCount - 1 ? `>${maxExact}` : `${start}–${i * step}`;
      return {title, label, all, selected, group, values: []};
    });
    let peak = 0;
    function drawBar(rect, count) {
      const height = peak ? count * 39 / peak : 0;
      rect.setAttribute('y', 40 - height);
      rect.setAttribute('height', height);
    }
    return {
      set(values) {
        for (const bucket of bins) bucket.values.length = 0;
        for (const value of values) {
          const position = sliderPosition(value);
          if (Number.isFinite(position)) bins[bucketIndex(position)].values.push(position);
        }
        peak = Math.max(...bins.map(bin => bin.values.length));
        bins.forEach(bin => {
          const count = bin.values.length;
          bin.group.dataset.count = String(count);
          drawBar(bin.all, count);
          bin.title.textContent = `${bin.label} ms · ${count} 个读数`;
        });
        return peak > 0;
      },
      select(low, high) {
        for (const bin of bins) {
          const count = bin.values.reduce((sum, value) => sum + Number(low <= value && value <= high), 0);
          bin.group.dataset.selected = String(count);
          drawBar(bin.selected, count);
        }
      }
    };
  }

  function mount(container, options = {}) {
    const id = 'smr-' + (++sequence);
    container.innerHTML = `<section class="smr" aria-labelledby="${id}-title">
      <div class="smr-head"><div class="smr-labels"><h2 id="${id}-title">延迟范围</h2><output data-range-value for="${id}-low ${id}-high" aria-live="off"></output></div>
      <button type="button" class="smr-reset" data-range-reset>重置</button></div>
      <div class="smr-plot"><svg data-range-histogram viewBox="0 0 ${last} 40" preserveAspectRatio="none" role="img" aria-label="延迟分布，1 至 300 毫秒每 5 毫秒一组，小于 1 和大于 300 毫秒分别计数"></svg><small class="smr-empty" hidden>暂无延迟读数</small></div>
      <div class="smr-slider" data-range-track><div class="smr-rail"><div class="smr-fill"></div><i class="smr-thumb smr-thumb-low"></i><i class="smr-thumb smr-thumb-high"></i></div>
      <input type="range" class="smr-native" data-bound="low" aria-label="延迟下限" min="${first}" step="1" id="${id}-low">
      <input type="range" class="smr-native" data-bound="high" aria-label="延迟上限" max="${last}" step="1" id="${id}-high"></div>
      <div class="smr-axis" aria-hidden="true"><span>&lt;1</span><span>100</span><span>200</span><span>&gt;300 ms</span></div>
      <p class="smr-hint"><span>任一监测目标落入区间即命中</span><span>左右拖动手柄调整范围</span></p></section>`;
    const root = container.firstElementChild;
    const output = root.querySelector('output'), track = root.querySelector('[data-range-track]');
    const rail = root.querySelector('.smr-rail'), reset = root.querySelector('[data-range-reset]');
    const lower = root.querySelector('[data-bound=low]'), upper = root.querySelector('[data-bound=high]');
    const lowThumb = root.querySelector('.smr-thumb-low'), highThumb = root.querySelector('.smr-thumb-high');
    const stops = bands.map(({id, max}, index) => {
      const start = index ? bands[index - 1].max : first;
      return `var(--lat-${id}) ${start * 100 / last}% ${Math.min(max, last) * 100 / last}%`;
    });
    root.style.setProperty('--smr-scale', `linear-gradient(to right, ${stops.join(', ')})`);
    const empty = root.querySelector('.smr-empty');
    const chart = histogram(root.querySelector('svg'));
    let low = limit(options.low ?? first, first, last);
    let high = limit(options.high ?? last, low, last);
    let drag = null;

    function paint() {
      lower.max = high; upper.min = low;
      lower.value = low; upper.value = high;
      lower.setAttribute('aria-valuetext', boundText(low));
      upper.setAttribute('aria-valuetext', boundText(high));
      output.value = rangeText(low, high);
      root.style.setProperty('--smr-low', low * 100 / last + '%');
      root.style.setProperty('--smr-high', high * 100 / last + '%');
      lowThumb.dataset.latencyBand = bandFor(low);
      highThumb.dataset.latencyBand = bandFor(high);
      chart.select(low, high);
    }
    function change(a, b) {
      if (a === low && b === high) return;
      low = a; high = b;
      paint();
      options.onChange?.(low, high);
    }
    lower.addEventListener('input', () => change(lower.valueAsNumber, high));
    upper.addEventListener('input', () => change(low, upper.valueAsNumber));
    reset.addEventListener('click', () => change(first, last));

    function positionAt(x, rect = rail.getBoundingClientRect()) {
      return (x - rect.left) / rect.width * last;
    }
    function updatePointer(x, value = positionAt(x)) {
      if (!drag.input) {
        // At a shared position, movement left always opens the lower bound; right opens the upper.
        if (Math.abs(x - drag.start) < 2) return;
        drag.input = x < drag.start ? lower : upper;
        drag.input.focus({preventScroll:true});
      }
      const bound = limit(value - drag.offset, Number(drag.input.min), Number(drag.input.max));
      if (bound === drag.input.valueAsNumber) return;
      drag.input.value = bound;
      drag.input.dispatchEvent(new Event('input', {bubbles:true}));
    }
    track.addEventListener('pointerdown', e => {
      if (drag || e.button !== 0) return;
      e.preventDefault();
      const rect = rail.getBoundingClientRect();
      const value = positionAt(e.clientX, rect);
      const handle = value < (low + high) / 2 ? lower : upper;
      const offset = value - handle.valueAsNumber;
      const knobRadius = (e.pointerType === 'touch' ? 22 : 12) * last / rect.width;
      const nearKnob = Math.abs(offset) <= knobRadius;
      drag = {id:e.pointerId, start:e.clientX, input:low === high && nearKnob ? null : handle,
        offset:nearKnob ? offset : 0};
      track.setPointerCapture(e.pointerId);
      drag.input?.focus({preventScroll:true});
      updatePointer(e.clientX, value);
    });
    // A fast slider drag can start a browser fling that consumes the next tap.
    track.addEventListener('touchmove', e => {
      if (drag && e.cancelable) e.preventDefault();
    }, {passive:false});
    track.addEventListener('pointermove', e => {if (drag?.id === e.pointerId) updatePointer(e.clientX);});
    track.addEventListener('pointerup', e => {
      if (drag?.id !== e.pointerId) return;
      updatePointer(e.clientX);
      if (!drag.input) (low === last ? lower : upper).focus({preventScroll:true});
      endPointer(e);
    });
    function endPointer(e) {
      if (drag?.id !== e.pointerId) return;
      drag = null;
    }
    track.addEventListener('lostpointercapture', endPointer);
    track.addEventListener('pointercancel', endPointer);
    paint();
    return {
      matches(ms) {
        const position = sliderPosition(ms);
        return low <= position && position <= high;
      },
      setReadings(values) {
        empty.hidden = chart.set(values);
        chart.select(low, high);
      }
    };
  }
  window.serviceRange = {mount, bands, bandFor};
})();
