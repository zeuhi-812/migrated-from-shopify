const ALLOWED_TAGS = new Set([
  'P', 'BR', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'UL', 'OL', 'LI',
  'A', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'SPAN', 'DIV', 'HR',
  'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'IMG', 'SMALL', 'SUB', 'SUP',
]);

const DROP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'FORM', 'INPUT', 'BUTTON',
  'TEXTAREA', 'SELECT', 'OPTION', 'SVG', 'MATH', 'LINK', 'META', 'BASE',
  'NOSCRIPT', 'TEMPLATE', 'VIDEO', 'AUDIO', 'SOURCE',
]);

const SAFE_ATTRS = new Set([
  'href', 'src', 'alt', 'title', 'width', 'height', 'class', 'target', 'rel', 'colspan', 'rowspan',
]);

/**
 * Nettoie un HTML de description avant rendu : supprime les balises et attributs dangereux.
 */
export function sanitizeHtml(html) {
  if (!html) return '';
  const doc = new DOMParser().parseFromString(String(html), 'text/html');

  const walk = (node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) continue;
      if (child.nodeType !== Node.ELEMENT_NODE) {
        child.remove();
        continue;
      }
      if (DROP_TAGS.has(child.tagName)) {
        child.remove();
        continue;
      }
      if (!ALLOWED_TAGS.has(child.tagName)) {
        // balise inconnue : on garde son contenu texte, on retire la balise
        while (child.firstChild) node.insertBefore(child.firstChild, child);
        child.remove();
        walk(node);
        return;
      }
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase();
        const value = (attr.value || '').trim();
        if (name === 'href') {
          if (!/^(https?:\/\/|mailto:|\/)/i.test(value)) child.removeAttribute(attr.name);
        } else if (name === 'src') {
          if (!/^(https?:\/\/|\/)/i.test(value)) child.removeAttribute(attr.name);
        } else if (!SAFE_ATTRS.has(name)) {
          child.removeAttribute(attr.name);
        }
      }
      if (child.tagName === 'A') {
        child.setAttribute('rel', 'noopener noreferrer');
        child.setAttribute('target', '_blank');
      }
      walk(child);
    }
  };

  walk(doc.body);
  return doc.body.innerHTML;
}