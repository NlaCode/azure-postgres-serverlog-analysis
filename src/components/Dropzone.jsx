// Área de soltar/selecionar arquivos de log.
import { useRef, useState } from 'react';
import { CloudUploadIcon } from '@hugeicons/core-free-icons';
import Icon from './Icon.jsx';

export const ACCEPT = '.log,.txt,.csv,.json,.ndjson';

export default function Dropzone({ onFiles, compact = false }) {
  const inputRef = useRef(null);
  const [over, setOver] = useState(false);

  const take = (list) => {
    const files = Array.from(list || []);
    if (files.length) onFiles(files);
  };

  return (
    <div
      className="dropzone"
      data-over={over ? '' : undefined}
      data-compact={compact ? '' : undefined}
      role="button"
      tabIndex={0}
      onClick={() => inputRef.current && inputRef.current.click()}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inputRef.current.click(); } }}
      onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); e.stopPropagation(); setOver(false); take(e.dataTransfer.files); }}
    >
      <span className="dropzone__icon"><Icon icon={CloudUploadIcon} size={compact ? 20 : 26} /></span>
      <div className="dropzone__text">
        <strong>Solte os arquivos aqui ou clique para escolher</strong>
        <span>.log / .txt do Azure · CSV, JSON ou NDJSON do Log Analytics</span>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT}
        multiple
        hidden
        onChange={(e) => { take(e.target.files); e.target.value = ''; }}
      />
    </div>
  );
}
