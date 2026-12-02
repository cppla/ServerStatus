(() => {
  'use strict';

  const first = 0, maxExact = 300, last = maxExact + 1;
  const step = 5, bucketCount = maxExact / step + 2;
  const namespace = 'http://www.w3.org/2000/svg';
  let sequence = 0;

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

  function histogram(svg, gradientId) {
    const defs = svgNode('defs', {});
    const gradient = svgNode('linearGradient', {id: gradientId, gradientUnits: 'userSpaceOnUse', y1: 0, y2: 0});
    for (const [offset, color] of [['0%', 'var(--smr-teal)'], ['52%', 'var(--smr-blue)'], ['100%', 'var(--smr-indigo)']]) {
      gradient.append(svgNode('stop', {offset, 'stop-color': color}));
    }
    defs.append(gradient);
    svg.append(defs);
    const bins = Array.from({length: bucketCount}, (_, i) => {
      const attrs = {x: i * 10 + 1, width: 8, y: 40, height: 0, rx: .8};
      const group = svgNode('g', {'data-bucket': i});
      const title = svgNode('title', {});
      const all = svgNode('rect', {...attrs, class: 'smr-all'});
      const selected = svgNode('rect', {...attrs, fill: `url(#${gradientId})`});
      group.append(title, all, selected);
      svg.append(group);
      const start = (i - 1) * step + 1;
      const label = i === 0 ? '<1' : i === bucketCount - 1 ? `>${maxExact}` : `${start}–${i * step}`;
      return {title, label, all, selected, group, values: []};
    });
    let peak = 0;
    return {
      set(values) {
        for (const bucket of bins) bucket.values.length = 0;
        for (const value of values) {
          const position = sliderPosition(value);
          if (Number.isFinite(position)) bins[bucketIndex(position)].values.push(position);
        }
        peak = Math.max(...bins.map(bin => bin.values.length));
        bins.forEach(bin => {
          const height = peak ? bin.values.length * 39 / peak : 0;
          bin.group.dataset.count = String(bin.values.length);
          bin.all.setAttribute('y', 40 - height);
          bin.all.setAttribute('height', height);
          bin.title.textContent = `${bin.label} ms · ${bin.values.length} 个读数`;
        });
        return peak > 0;
      },
      select(low, high) {
        const x1 = (bucketIndex(low) + .5) * 10;
        gradient.setAttribute('x1', x1);
        gradient.setAttribute('x2', Math.max(x1 + 1, (bucketIndex(high) + .5) * 10));
        for (const bin of bins) {
          const count = bin.values.reduce((sum, value) => sum + Number(low <= value && value <= high), 0);
          const height = peak ? count * 39 / peak : 0;
          bin.group.dataset.selected = String(count);
          bin.selected.setAttribute('y', 40 - height);
          bin.selected.setAttribute('height', height);
        }
      }
    };
  }

  function mount(container, options = {}) {
    const id = 'smr-' + (++sequence);
    container.innerHTML = `<section class="smr" aria-labelledby="${id}-title">
      <div class="smr-head"><div class="smr-labels"><h2 id="${id}-title">延迟范围</h2><output data-range-value></output></div>
      <button type="button" class="smr-reset" data-range-reset>重置</button></div>
      <div class="smr-plot"><svg data-range-histogram viewBox="0 0 ${bucketCount * 10} 40" preserveAspectRatio="none" role="img" aria-label="延迟分布，1 至 300 毫秒每 5 毫秒一组，小于 1 和大于 300 毫秒分别计数"></svg><small class="smr-empty" hidden>暂无延迟读数</small></div>
      <div class="smr-slider" data-range-track><div class="smr-rail"><div class="smr-fill"></div><i class="smr-thumb smr-thumb-low"></i><i class="smr-thumb smr-thumb-high"></i></div>
      <input type="range" class="smr-native" data-bound="low" aria-label="延迟下限" step="1" id="${id}-low">
      <input type="range" class="smr-native" data-bound="high" aria-label="延迟上限" step="1" id="${id}-high"></div>
      <div class="smr-axis" aria-hidden="true"><span>&lt;1</span><span>100</span><span>200</span><span>&gt;300 ms</span></div>
      <p class="smr-hint"><span>任一监测目标落入区间即命中</span><span>拖动手柄调整范围，拖动选区平移</span></p></section>`;
    const root = container.firstElementChild;
    const output = root.querySelector('output'), track = root.querySelector('[data-range-track]');
    const rail = root.querySelector('.smr-rail'), reset = root.querySelector('[data-range-reset]');
    const lower = root.querySelector('[data-bound=low]'), upper = root.querySelector('[data-bound=high]');
    const empty = root.querySelector('.smr-empty');
    const chart = histogram(root.querySelector('svg'), id + '-gradient');
    const initialLow = limit(options.low ?? 20, first, last);
    const initialHigh = limit(options.high ?? 80, initialLow, last);
    let low = initialLow, high = initialHigh;
    let drag = null;
    output.setAttribute('for', `${id}-low ${id}-high`);
    // The output is visible, while each native slider announces its own changing value.
    output.setAttribute('aria-live', 'off');

    function paint() {
      lower.min = first; lower.max = high;
      upper.min = low; upper.max = last;
      lower.value = low; upper.value = high;
      lower.setAttribute('aria-valuetext', boundText(low));
      upper.setAttribute('aria-valuetext', boundText(high));
      output.value = rangeText(low, high);
      root.style.setProperty('--smr-low', (low - first) * 100 / (last - first) + '%');
      root.style.setProperty('--smr-high', (high - first) * 100 / (last - first) + '%');
      chart.select(low, high);
    }
    function change(a, b) {
      if (a === low && b === high) return;
      low = a; high = b;
      paint();
      options.onChange?.(low, high);
    }
    lower.addEventListener('input', () => change(limit(lower.valueAsNumber, first, high), high));
    upper.addEventListener('input', () => change(low, limit(upper.valueAsNumber, low, last)));
    reset.addEventListener('click', () => change(initialLow, initialHigh));

    function updatePointer(x, released = false) {
      const rect = rail.getBoundingClientRect();
      const value = first + (x - rect.left) / rect.width * (last - first);
      if (drag.canPan) {
        const distance = x - drag.start;
        if (!drag.panning && Math.abs(distance) >= 4) {
          drag.panning = true;
          track.dataset.panning = 'true';
        }
        if (drag.panning) {
          const width = drag.high - drag.low;
          const left = limit(drag.low + distance / rect.width * (last - first), first, last - width);
          if (left !== low) {
            change(left, left + width);
            lower.dispatchEvent(new Event('input', {bubbles:true}));
            upper.dispatchEvent(new Event('input', {bubbles:true}));
          }
          return;
        }
        // A tap inside the interval selects the nearer endpoint on release.
        if (!released) return;
      }
      if (!drag.input) {
        // At a shared position, movement left always opens the lower bound; right opens the upper.
        if (Math.abs(x - drag.start) < 2) return;
        drag.input = x < drag.start ? lower : upper;
        drag.input.focus({preventScroll:true});
      }
      const bound = drag.input === lower ? limit(value - drag.offset, first, high) : limit(value - drag.offset, low, last);
      if (bound === +drag.input.value) return;
      drag.input.value = bound;
      drag.input.dispatchEvent(new Event('input', {bubbles:true}));
    }
    track.addEventListener('pointerdown', e => {
      if (drag || e.button !== 0) return;
      e.preventDefault();
      const rect = rail.getBoundingClientRect();
      const value = first + (e.clientX - rect.left) / rect.width * (last - first);
      const lowDistance = Math.abs(value - low), highDistance = Math.abs(value - high);
      const inside = value > low && value < high;
      let knobRadius = (e.pointerType === 'touch' ? 22 : 12) * (last - first) / rect.width;
      // Reserve the middle of a narrow interval for panning even when the handle hit areas overlap.
      if (inside) knobRadius = Math.min(knobRadius, (high - low) * .4);
      const nearKnob = Math.min(lowDistance, highDistance) <= knobRadius;
      let input = lowDistance < highDistance || (lowDistance === highDistance && value <= low) ? lower : upper;
      if (low === high && nearKnob) input = null;
      // A full interval cannot pan. An interior drag adjusts the nearer endpoint instead.
      const canPan = (low > first || high < last) && !nearKnob && inside;
      drag = {id:e.pointerId, start:e.clientX, input, low, high, canPan, panning:false,
        offset:nearKnob ? value - (input === upper ? high : low) : 0};
      track.setPointerCapture(e.pointerId);
      if (input) input.focus({preventScroll:true});
      updatePointer(e.clientX);
    });
    // A fast slider drag can start a browser fling that consumes the next tap.
    track.addEventListener('touchmove', e => {
      if (drag && e.cancelable) e.preventDefault();
    }, {passive:false});
    track.addEventListener('pointermove', e => {if (drag?.id === e.pointerId) updatePointer(e.clientX);});
    track.addEventListener('pointerup', e => {
      if (drag?.id !== e.pointerId) return;
      updatePointer(e.clientX, true);
      if (!drag.input) (low === last ? lower : upper).focus({preventScroll:true});
      endPointer(e);
    });
    function endPointer(e) {
      if (drag?.id !== e.pointerId) return;
      drag = null;
      delete track.dataset.panning;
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
  window.serviceRange = {mount};
})();
