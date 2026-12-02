import React, { useEffect, useMemo, useRef, useState } from 'react';

export default function CommandPalette({ open, onClose, actions }) {
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIdx(0);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter((a) =>
      a.label.toLowerCase().includes(q)
      || (a.category || '').toLowerCase().includes(q)
      || (a.keywords || '').toLowerCase().includes(q)
    );
  }, [actions, query]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [filtered.length]);

  if (!open) return null;

  const handleKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIdx((i) => Math.min(filtered.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIdx((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter' && filtered[selectedIdx]) {
      e.preventDefault();
      filtered[selectedIdx].run();
      onClose();
    }
  };

  return (
    <div className="f-backdrop" onClick={onClose} role="dialog" aria-modal="true" aria-label="快捷命令面板">
      <div className="cmd-palette" onClick={(e) => e.stopPropagation()} onKeyDown={handleKeyDown}>
        <input
          ref={inputRef}
          className="cmd-input"
          placeholder="输入命令、设备名或页面名称…（↑↓ 选择，Enter 执行，Esc 关闭）"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="cmd-list" role="listbox">
          {filtered.length === 0 ? (
            <div className="caption" style={{ padding: '16px 12px', textAlign: 'center' }}>
              没有匹配的命令
            </div>
          ) : (
            filtered.map((item, idx) => (
              <button
                key={item.id}
                role="option"
                aria-selected={idx === selectedIdx}
                className={`cmd-item ${idx === selectedIdx ? 'selected' : ''}`}
                onClick={() => { item.run(); onClose(); }}
              >
                <span className="row">
                  <span>{item.icon || '▸'}</span>
                  <span style={{ fontWeight: 500 }}>{item.label}</span>
                  {item.category && <span className="f-pill">{item.category}</span>}
                </span>
                {item.shortcut && <span className="kbd-chip">{item.shortcut}</span>}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
