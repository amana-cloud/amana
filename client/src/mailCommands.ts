import {
  BookUser,
  CalendarDays,
  Inbox,
  Keyboard,
  Languages,
  Moon,
  PanelRight,
  Pencil,
  Plus,
  Rows3,
  Settings as SettingsIcon,
  Sun,
  Tag,
} from 'lucide-react';
import type { AppId } from './apps';
import type { Command } from './components/CommandPalette';
import { FOLDER_ICONS, FOLDERS } from './folders';
import { LANGUAGES, type Lang } from './i18n';
import type { Messages } from './i18n/fr';
import type { Settings } from './settings';
import type { Label, View } from './types';

interface Options {
  t: Messages;
  lang: Lang;
  setLang: (lang: Lang) => void;
  labels: Label[];
  settings: Settings;
  changeSettings: (patch: Partial<Settings>) => void;
  compose: () => void;
  changeView: (view: View) => void;
  goApp: (app: AppId) => void;
  openLabelDialog: () => void;
  openSettings: () => void;
  openShortcuts: () => void;
}

/** What the mail's command palette offers: writing, going to a folder or app, and the preferences. */
export function mailCommands(o: Options): Command[] {
  const { t, settings, changeSettings } = o;
  const otherLang = o.lang === 'fr' ? 'en' : 'fr';
  return [
    { id: 'compose', group: t.actions, label: t.compose, icon: Pencil, shortcut: 'C', run: () => o.compose() },
    ...FOLDERS.map((id) => ({
      id: `go:${id}`,
      group: t.goTo,
      label: t.folders[id],
      icon: FOLDER_ICONS[id],
      run: () => o.changeView(id),
    })),
    ...o.labels.map((l) => ({
      id: `go:label:${l.id}`,
      group: t.goTo,
      label: l.name,
      icon: Tag,
      run: () => o.changeView(`label:${l.id}`),
    })),
    {
      id: 'go:calendar',
      group: t.goTo,
      label: t.appNames.calendar,
      icon: CalendarDays,
      run: () => o.goApp('calendar'),
    },
    {
      id: 'go:contacts',
      group: t.goTo,
      label: t.appNames.contacts,
      icon: BookUser,
      run: () => o.goApp('contacts'),
    },
    { id: 'new-label', group: t.actions, label: t.newLabel, icon: Plus, run: () => o.openLabelDialog() },
    {
      id: 'theme',
      group: t.preferences,
      label: settings.theme === 'dark' ? t.lightTheme : t.darkTheme,
      icon: settings.theme === 'dark' ? Sun : Moon,
      run: () => changeSettings({ theme: settings.theme === 'dark' ? 'light' : 'dark' }),
    },
    {
      id: 'density',
      group: t.preferences,
      label: settings.density === 'compact' ? t.useComfortable : t.useCompact,
      icon: Rows3,
      run: () => changeSettings({ density: settings.density === 'compact' ? 'comfortable' : 'compact' }),
    },
    {
      id: 'pane',
      group: t.preferences,
      label: settings.readingPane === 'right' ? t.hidePane : t.showPane,
      icon: PanelRight,
      run: () => changeSettings({ readingPane: settings.readingPane === 'right' ? 'off' : 'right' }),
    },
    {
      id: 'tabs',
      group: t.preferences,
      label: settings.categories ? t.disableTabs : t.enableTabs,
      icon: Inbox,
      run: () => changeSettings({ categories: !settings.categories }),
    },
    {
      id: 'lang',
      group: t.preferences,
      label: LANGUAGES[otherLang],
      icon: Languages,
      run: () => o.setLang(otherLang),
    },
    {
      id: 'settings',
      group: t.preferences,
      label: t.settings,
      icon: SettingsIcon,
      run: o.openSettings,
    },
    {
      id: 'shortcuts',
      group: t.preferences,
      label: t.shortcuts,
      icon: Keyboard,
      shortcut: '?',
      run: o.openShortcuts,
    },
  ];
}
