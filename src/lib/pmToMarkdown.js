function inline(nodes = []) {
  return nodes
    .map((n) => {
      if (n.type === 'hardBreak') return '  \n';
      if (n.type !== 'text') return inline(n.content);
      let t = n.text || '';
      for (const m of n.marks || []) {
        if (m.type === 'bold') t = `**${t}**`;
        else if (m.type === 'italic') t = `*${t}*`;
        else if (m.type === 'code') t = '`' + t + '`';
        else if (m.type === 'strike') t = `~~${t}~~`;
        else if (m.type === 'link') t = `[${t}](${m.attrs?.href || ''})`;
      }
      return t;
    })
    .join('');
}

function block(node, indent = '') {
  const c = node.content || [];
  switch (node.type) {
    case 'doc':
      return c.map((n) => block(n, indent)).filter(Boolean).join('\n\n');
    case 'heading':
      return `${'#'.repeat(node.attrs?.level || 1)} ${inline(c)}`;
    case 'paragraph':
      return indent + inline(c);
    case 'blockquote':
      return c.map((n) => block(n)).join('\n\n').split('\n').map((l) => `> ${l}`).join('\n');
    case 'codeBlock':
      return '```' + (node.attrs?.language || '') + '\n' + inline(c) + '\n```';
    case 'horizontalRule':
      return '---';
    case 'bulletList':
    case 'orderedList':
      return c
        .map((li, i) => {
          const marker = node.type === 'orderedList' ? `${(node.attrs?.start || 1) + i}.` : '-';
          const parts = (li.content || []).map((n, j) =>
            j === 0 && n.type === 'paragraph' ? inline(n.content) : block(n, indent + '   ')
          );
          return `${indent}${marker} ${parts.join('\n')}`;
        })
        .join('\n');
    default:
      return c.length ? c.map((n) => block(n, indent)).join('\n') : '';
  }
}

export function pmToMarkdown(doc) {
  if (!doc || typeof doc !== 'object') return '';
  return block(doc).trim() + '\n';
}

export function downloadText(filename, text, type = 'text/plain') {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
