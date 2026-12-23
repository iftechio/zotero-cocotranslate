/* global document, Zotero */
/* Loaded by Zotero.PreferencePanes.register before settings.xhtml is inserted. */
document.addEventListener(
  'load',
  (e) => {
    if (e.target?.id === 'cocotranslate-settings-shell') Zotero.CocoTranslate?.settings.mount(e.target);
  },
  true,
);
document.addEventListener(
  'unload',
  (e) => {
    if (e.target?.id === 'cocotranslate-settings-shell') Zotero.CocoTranslate?.settings.unmount(e.target);
  },
  true,
);
