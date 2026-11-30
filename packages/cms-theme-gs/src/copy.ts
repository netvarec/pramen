// The theme's own words, in every language the editor ships.
//
// Only what the THEME adds. Everything the editor already says (a screen's name, its count,
// "Close", "Try again") arrives translated as a slot prop or is read with `useI18n().t`, so a
// deployment's `messages` override and the editor's own plural rules reach it without the theme
// restating them. What is here is the Graphic Standard's own voice: the sentence on the CTA
// pill, the dashboard's greeting and its sections, the dashboard tiles' statistics.
//
// `en` is the fallback for a language this file does not cover, per key, which is what
// `defineMessages` promises. `cs` is complete; `test/cms-theme-gs.test.ts` holds the two to the
// same keys and plural categories.

import { defineMessages, type Translation } from "@pramen/cms-editor/i18n";

export const en = {
  // --- the CTA pill: "Let's / create / something new", the middle word set in the brand face.
  "cta.lead": "Let's",
  "cta.emphasis": "create",
  "cta.tail": "something new",
  "cta.media.lead": "Let's",
  "cta.media.emphasis": "upload",
  "cta.media.tail": "new media",
  "cta.users.lead": "Invite",
  "cta.users.emphasis": "colleagues",
  "cta.users.tail": "to the team",

  // --- the media header's upload hub
  "media.hubOpen": "Upload media",
  "media.hubClose": "Close upload",
  "media.hubTitle": "Add files to the library",
  "media.hubBody": "Pick images, videos or documents from your device.",
  "media.emptyTitle": "Your media library is empty for now",
  "media.emptyDescription": "Upload images and files with the button in the header.",
  "media.previewLabel": "File preview",
  "media.detailsLabel": "File details",

  // --- the dashboard at `/`
  "home.welcome": "Welcome back",
  "home.title": "Content administration",
  "home.hubLabel": "What do you want to manage?",
  "home.hubTitleLead": "What do you want to",
  "home.hubTitleEm": "manage?",
  "home.hubClose": "Close the section menu",
  "home.cta.lead": "Let's",
  "home.cta.emphasis": "create",
  "home.cta.tail": "site content",
  "home.start": "Start",
  "home.startLabel": "Start: show what you can work on",
  "home.loadingSections": "Loading sections…",
  "home.group.content": "Site content",
  "home.group.quick": "Quick access",
  "home.openSection": "Open section",
  "home.tile.type": "Create, edit and publish site content.",
  "home.tile.collection": "Manage the records of this collection.",
  "home.tile.media": "Images and files for your content.",
  "home.tile.app": "A tool of this administration.",
  "home.stat.loading": "Loading current numbers…",
  "home.stat.failed": "The numbers could not be loaded.",
  "home.stat.retry": "Try again: {label}",
  /** The noun after a tile's number, WITHOUT the number: the tile sets the two apart. */
  "home.stat.entries": { one: "record in total", other: "records in total" },
  /** Deliberately not agreeing with a number: one line for pages, articles and events alike. */
  "home.stat.status": "Published {published} · drafts {draft}",
  /** Under a collection with no publish workflow. Says only that there is no publish step: whether
   * its rows are on the website is the app's ACL, which the dashboard cannot see. */
  "home.stat.noDrafts": "No drafts, saved changes apply at once",
  "home.stat.files": { one: "file in the library", other: "files in the library" },
  "home.stat.filesDetail": "Images and documents",

  // --- the create menu, and its trigger on the CTA pill
  "createMenu.titleLead": "Let's",
  "createMenu.titleEm": "create",
  "createMenu.titleTail": "something new",
  "createMenu.close": "Close",
  "createMenu.group.content": "Site content",
  "createMenu.group.quick": "Quick actions",
  "createMenu.hint.content": "Open the form for something new.",
  "createMenu.hint.screen": "Open this tool's form.",
  "createMenu.hint.invite": "Invite a colleague to manage this website.",
  "createMenu.hint.upload": "Upload files from your device.",
  "createMenu.hint.source": "Import a file from another library.",
  /** Read out with the pill's action: how to reach the menu from it. */
  "createMenu.pillHint": "Hold, or press Shift+F10, for everything you can create.",
  /** The pill's button on a screen with no action of its own: it opens the menu. */
  "createMenu.open": "Create",

  // --- the upload dialog: confirm, then a queue
  "upload.titleLead": "Upload",
  "upload.titleEm": "files to the library.",
  "upload.description": "Check the files you chose. They upload one after another when you confirm.",
  "upload.close": "Close",
  "upload.cancel": "Cancel",
  "upload.stop": "Stop",
  "upload.stopping": "Stopping…",
  "upload.start": { one: "Upload {count} file", other: "Upload {count} files" },
  "upload.retry": "Try again",
  "upload.progress": "Uploading {name} ({current}/{total})…",
  "upload.failedSummary": {
    one: "{count} file could not be uploaded. Files that finished are already in the library.",
    other: "{count} files could not be uploaded. Files that finished are already in the library.",
  },
  "upload.failedUnknown": "The upload failed.",
  "upload.status.waiting": "Waiting",
  "upload.status.uploading": "Uploading…",
  "upload.status.done": "Uploaded",
  "upload.status.failed": "Failed",
  "upload.remove": "Remove {name}",
  "upload.drop": "Drag files here, or",
  "upload.choose": "Choose files",
};

export const cs: Translation<typeof en> = {
  "cta.lead": "Pojďme",
  "cta.emphasis": "vytvořit",
  "cta.tail": "něco nového",
  "cta.media.lead": "Pojďme",
  "cta.media.emphasis": "nahrát",
  "cta.media.tail": "nová média",
  "cta.users.lead": "Pozvěte",
  "cta.users.emphasis": "kolegy",
  "cta.users.tail": "do týmu",

  "media.hubOpen": "Nahrát média",
  "media.hubClose": "Zavřít nahrávání",
  "media.hubTitle": "Přidat soubory do knihovny",
  "media.hubBody": "Vyberte obrázky, videa nebo dokumenty ze svého zařízení.",
  "media.emptyTitle": "Vaše knihovna médií je zatím prázdná",
  "media.emptyDescription": "Nahrajte obrázky a soubory pomocí tlačítka v hlavičce.",
  "media.previewLabel": "Náhled souboru",
  "media.detailsLabel": "Informace o souboru",

  "home.welcome": "Vítejte zpět",
  "home.title": "Správa obsahu",
  "home.hubLabel": "Co chcete spravovat?",
  "home.hubTitleLead": "Co chcete",
  "home.hubTitleEm": "spravovat?",
  "home.hubClose": "Zavřít nabídku sekcí",
  "home.cta.lead": "Pojďme",
  "home.cta.emphasis": "tvořit",
  "home.cta.tail": "obsah webu",
  "home.start": "Začít",
  "home.startLabel": "Začít: zobrazit možnosti práce s obsahem",
  "home.loadingSections": "Načítám dostupné sekce…",
  "home.group.content": "Obsah webu",
  "home.group.quick": "Rychlé přístupy",
  "home.openSection": "Otevřít sekci",
  "home.tile.type": "Vytvářejte, upravujte a publikujte obsah webu.",
  "home.tile.collection": "Spravujte záznamy této kolekce.",
  "home.tile.media": "Obrázky a soubory pro obsah webu.",
  "home.tile.app": "Nástroj této administrace.",
  "home.stat.loading": "Načítám aktuální čísla…",
  "home.stat.failed": "Čísla se nepodařilo načíst.",
  "home.stat.retry": "Zkusit načíst znovu: {label}",
  "home.stat.entries": { one: "záznam celkem", few: "záznamy celkem", many: "záznamu celkem", other: "záznamů celkem" },
  // "Publikováno", not "publikovaných": the neutral form agrees with no number and no gender,
  // and this one line counts Stránky (f.), Články (m.) and Akce (f.) alike.
  "home.stat.status": "Publikováno {published} · v konceptu {draft}",
  "home.stat.noDrafts": "Bez konceptů, uložené změny platí hned",
  "home.stat.files": { one: "soubor v knihovně", few: "soubory v knihovně", many: "souboru v knihovně", other: "souborů v knihovně" },
  "home.stat.filesDetail": "Obrázky a dokumenty",

  "createMenu.titleLead": "Pojďme",
  "createMenu.titleEm": "vytvořit",
  "createMenu.titleTail": "něco nového",
  "createMenu.close": "Zavřít",
  "createMenu.group.content": "Obsah webu",
  "createMenu.group.quick": "Rychlé akce",
  "createMenu.hint.content": "Otevřít formulář pro nový obsah.",
  "createMenu.hint.screen": "Otevřít formulář tohoto nástroje.",
  "createMenu.hint.invite": "Pozvat kolegu ke správě webu.",
  "createMenu.hint.upload": "Nahrát soubory ze zařízení.",
  "createMenu.hint.source": "Importovat soubor z jiné knihovny.",
  "createMenu.pillHint": "Podržením nebo klávesami Shift+F10 otevřete vše, co můžete vytvořit.",
  "createMenu.open": "Vytvořit",

  "upload.titleLead": "Nahrajte",
  "upload.titleEm": "soubory do knihovny.",
  "upload.description": "Zkontrolujte vybrané soubory. Po potvrzení se nahrají jeden po druhém.",
  "upload.close": "Zavřít",
  "upload.cancel": "Zrušit",
  "upload.stop": "Zastavit",
  "upload.stopping": "Zastavuji…",
  "upload.start": { one: "Nahrát {count} soubor", few: "Nahrát {count} soubory", many: "Nahrát {count} souboru", other: "Nahrát {count} souborů" },
  "upload.retry": "Zkusit znovu",
  "upload.progress": "Nahrávám {name} ({current}/{total})…",
  "upload.failedSummary": {
    one: "{count} soubor se nepodařilo nahrát. Dokončené soubory už jsou v knihovně.",
    few: "{count} soubory se nepodařilo nahrát. Dokončené soubory už jsou v knihovně.",
    many: "{count} souboru se nepodařilo nahrát. Dokončené soubory už jsou v knihovně.",
    other: "{count} souborů se nepodařilo nahrát. Dokončené soubory už jsou v knihovně.",
  },
  "upload.failedUnknown": "Nahrání se nepodařilo.",
  "upload.status.waiting": "Čeká",
  "upload.status.uploading": "Nahrávám…",
  "upload.status.done": "Nahráno",
  "upload.status.failed": "Selhalo",
  "upload.remove": "Odebrat {name}",
  "upload.drop": "Přetáhněte soubory sem, nebo",
  "upload.choose": "Vybrat soubory",
};

export const copy = defineMessages({ en, cs });
