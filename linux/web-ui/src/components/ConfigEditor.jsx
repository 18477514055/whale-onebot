import React, { useEffect, useMemo, useRef, useState } from 'react';

function getByPath(obj, dotted) {
  if (!obj || !dotted) return undefined;
  let cur = obj;
  for (const part of dotted.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function setByPath(obj, dotted, value) {
  const clone = structuredClone(obj || {});
  const parts = dotted.split('.');
  let cur = clone;
  for (let i = 0; i < parts.length - 1; i++) {
    if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
  return clone;
}

export default function ConfigEditor({ schema, config, onChange, onSave, saving, groupFilter = null, title = '', subtitle = '' }) {
  const groups = useMemo(() => {
    const raw = schema?.groups || [];
    const nonEmpty = raw.filter((g) => (g.sections || []).some((s) => (s.fields || []).length > 0));
    if (Array.isArray(groupFilter) && groupFilter.length > 0) {
      return nonEmpty.filter((g) => groupFilter.includes(g.id));
    }
    return nonEmpty;
  }, [schema, groupFilter]);
  const [activeGroupId, setActiveGroupId] = useState(groups[0]?.id || 'group-0');
  const [query, setQuery] = useState('');
  const searchRef = useRef(null);
  const rootRef = useRef(null);

  useEffect(() => {
    if (groups.length && !groups.some((g) => g.id === activeGroupId)) {
      setActiveGroupId(groups[0].id);
    }
  }, [groups, activeGroupId]);

  useEffect(() => {
    const onKey = (e) => {
      // 仅当前可见标签页响应 Ctrl+S / Ctrl+F，杜绝后台隐藏标签页误保存
      if (!rootRef.current || rootRef.current.offsetParent === null) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (!saving) onSave();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onSave, saving]);

  const filteredSections = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q) {
      const matched = [];
      for (const g of groups) {
        for (const s of g.sections || []) {
          const fields = (s.fields || []).filter((f) =>
            (f.label || '').toLowerCase().includes(q)
            || (f.path || '').toLowerCase().includes(q)
            || (f.hint || '').toLowerCase().includes(q)
          );
          if (fields.length) matched.push({ ...s, groupTitle: g.title, fields });
        }
      }
      return matched;
    }
    const g = groups.find((x) => x.id === activeGroupId) || groups[0];
    return g ? (g.sections || []).map((s) => ({ ...s, groupTitle: g.title })) : [];
  }, [groups, activeGroupId, query]);

  const updateField = (path, val) => onChange(setByPath(config, path, val));

  const renderField = (f) => {
    const raw = getByPath(config, f.path);
    const factor = f.factor && f.factor > 0 ? f.factor : 1;

    if (f.type === 'bool') {
      const checked = raw === undefined ? Boolean(f.defBool) : Boolean(raw);
      return (
        <label className="row" style={{ cursor: 'pointer' }}>
          <input type="checkbox" checked={checked} onChange={(e) => updateField(f.path, e.target.checked)} />
          <span className="muted">{checked ? '已开启' : '已关闭'}</span>
        </label>
      );
    }

    if (f.type === 'int' || f.type === 'dec') {
      const display = raw === undefined || raw === null ? '' : Number((Number(raw) / factor).toFixed(4));
      return (
        <input
          className="f-input"
          type="number"
          step={f.type === 'dec' ? '0.01' : '1'}
          value={display}
          placeholder={f.hasRange ? `${f.min} ~ ${f.max}` : ''}
          onChange={(e) => {
            if (e.target.value === '') return;
            const num = Number(e.target.value) * factor;
            updateField(f.path, f.type === 'int' ? Math.round(num) : num);
          }}
        />
      );
    }

    if (f.type === 'enum' && Array.isArray(f.values)) {
      return (
        <select className="f-select" value={raw ?? f.values[0] ?? ''} onChange={(e) => updateField(f.path, e.target.value)}>
          {f.values.map((v, i) => (
            <option key={v} value={v}>{(f.valueLabels && f.valueLabels[i]) || v}</option>
          ))}
        </select>
      );
    }

    if (f.type === 'multi') {
      return (
        <textarea
          className="f-textarea"
          rows={3}
          value={raw ?? ''}
          placeholder={f.placeholder || ''}
          onChange={(e) => updateField(f.path, e.target.value)}
        />
      );
    }

    if (f.type === 'list') {
      const arr = Array.isArray(raw) ? raw : [];
      return (
        <input
          className="f-input"
          value={arr.join(', ')}
          placeholder="多项以英文逗号分隔"
          onChange={(e) => updateField(f.path, e.target.value.split(',').map((s) => s.trim()).filter(Boolean))}
        />
      );
    }

    if (f.type === 'map') {
      const text = raw && typeof raw === 'object' ? JSON.stringify(raw) : '{}';
      return (
        <input
          key={`${f.path}:${text}`}
          className="f-input mono"
          defaultValue={text}
          placeholder='JSON 映射，如 {"123456": 0.3}'
          onBlur={(e) => {
            try {
              const parsed = JSON.parse(e.target.value || '{}');
              if (JSON.stringify(parsed) !== text) updateField(f.path, parsed);
            } catch {}
          }}
        />
      );
    }

    return (
      <input
        className="f-input"
        value={raw ?? ''}
        placeholder={f.placeholder || ''}
        onChange={(e) => updateField(f.path, e.target.value)}
      />
    );
  };

  return (
    <div ref={rootRef} className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      <div className="f-card">
        <div className="row-between">
          <div>
            <div style={{ fontWeight: 600, fontSize: 15 }}>
              {title || `运行端共享配置面板（${groups.length} 组）`}
            </div>
            <div className="caption">{subtitle || '与 Android 端 BotConfigSchema 100% 同源，按 Ctrl+F 快速搜索 · Ctrl+S 保存热重载'}</div>
          </div>
          <div className="row">
            <input
              ref={searchRef}
              className="f-input"
              style={{ width: 240 }}
              placeholder="搜索配置项或路径 (Ctrl+F)…"
              aria-label="搜索配置项"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button className="f-btn primary" disabled={saving} onClick={onSave} title="保存并热重载 (Ctrl+S)">
              {saving ? '保存中…' : '保存并重载'}
            </button>
          </div>
        </div>
        {!query && (
          <div className="row" style={{ marginTop: 12, gap: 6 }}>
            {groups.map((g) => (
              <button
                key={g.id}
                className={`f-btn sm ${activeGroupId === g.id ? 'primary' : 'subtle'}`}
                onClick={() => setActiveGroupId(g.id)}
              >
                {g.title}
              </button>
            ))}
          </div>
        )}
      </div>

      {filteredSections.map((sec, idx) => (
        <div className="f-card" key={`${sec.groupTitle}-${sec.title}-${idx}`}>
          <div className="f-card-header">
            <h2 className="f-card-title">{sec.groupTitle} · {sec.title}</h2>
            <span className="f-pill">{sec.fields.length} 项</span>
          </div>
          {sec.note && <div className="caption" style={{ marginBottom: 10 }}>{sec.note}</div>}
          <div>
            {sec.fields.map((f) => (
              <div
                key={f.path}
                className="f-list-row"
                style={{ display: 'grid', gridTemplateColumns: 'minmax(200px, 1fr) minmax(220px, 1.15fr)', alignItems: 'center' }}
              >
                <div>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{f.label}</div>
                  {f.hint && <div className="caption">{f.hint}</div>}
                  <div className="caption mono" style={{ opacity: 0.72 }}>{f.path}</div>
                </div>
                <div>{renderField(f)}</div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
