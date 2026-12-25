// Entry point, loaded by addon/bootstrap.js into the plugin's script scope.
import './globals.ts'
import { watchAccount } from './account.ts'
import { registerCallbackEndpoint, unregisterCallbackEndpoint, startLogin } from './auth/login.ts'
import { isSignedIn, loadSession, signOut } from './auth/session.ts'
import { log, webLocale } from './env.ts'
import { watchGlossaries } from './glossaries.ts'
import { setLocale } from './i18n/index.ts'
import { loadPlans } from './settings.ts'
import * as jobs from './translate/jobs.ts'
import { watchOutputReplacements } from './translate/outputs.ts'
import { registerItemPane } from './ui/item-pane.ts'
import { addMenu, removeMenu } from './ui/menu.ts'
import { addStyles, removeFrom, render, showPopup, watchJobs } from './ui/popup.ts'
import { openLogin } from './ui/login-dialog.ts'
import { registerReaderButton } from './ui/reader-button.ts'
import { closeReportDialog, openReportDialog } from './ui/report-dialog.ts'
import { mount, openSettings, registerSettingsPane, unmount } from './ui/settings-pane.ts'
import { addToolbarButton, removeToolbarButton, watchToolbar } from './ui/toolbar.ts'

const cleanups: (() => void)[] = []

const hooks = {
  async onStartup(): Promise<void> {
    setLocale(webLocale())
    log(`starting ${__VERSION__}${__DEV__ ? ' (dev)' : ''} in ${webLocale()}`)
    registerCallbackEndpoint()
    await loadSession()
    cleanups.push(
      watchJobs(),
      watchOutputReplacements({ isTrackedId: jobs.isTrackingItem, onReplaced: jobs.replaceTrackedItem }),
      watchToolbar(),
      watchAccount(),
      watchGlossaries(),
    )
    void loadPlans()
    try {
      await registerSettingsPane()
    } catch (e) {
      Zotero.logError(e)
    }
    for (const register of [registerItemPane, registerReaderButton]) {
      try {
        cleanups.push(register())
      } catch (e) {
        Zotero.logError(e)
      }
    }
    for (const win of Zotero.getMainWindows()) hooks.onMainWindowLoad(win)
    jobs.resumeSavedJobs()
    if (jobs.allJobs().length) showPopup()
  },

  onMainWindowLoad(win: ZoteroMainWindow): void {
    // the item pane section's title
    win.MozXULElement.insertFTLIfNeeded('cocotranslate.ftl')
    addStyles(win)
    addMenu(win)
    if (Array.isArray(win.ZoteroPane?.libraryViews)) {
      for (const view of win.ZoteroPane.libraryViews) addToolbarButton(win, view)
    } else {
      addToolbarButton(win)
    }
    render()
  },

  onMainWindowUnload(win: ZoteroMainWindow): void {
    removeMenu(win)
    removeToolbarButton(win)
    removeFrom(win)
  },

  onLibraryViewLoad(win: ZoteroMainWindow, libraryView: ZoteroLibraryView): void {
    addToolbarButton(win, libraryView)
  },

  onLibraryViewUnload(win: ZoteroMainWindow, libraryView: ZoteroLibraryView): void {
    removeToolbarButton(win, libraryView)
  },

  onShutdown(): void {
    jobs.stopAll()
    closeReportDialog()
    for (const off of cleanups.splice(0)) off()
    for (const win of Zotero.getMainWindows()) hooks.onMainWindowUnload(win)
    unregisterCallbackEndpoint()
    delete Zotero.CocoTranslate
  },
}

Zotero.CocoTranslate = {
  hooks,
  // called from addon/content/settings.js
  settings: { mount, unmount },
  // for Zotero's Run JavaScript window while developing
  api: { jobs, startLogin, openLogin, signOut, isSignedIn, showPopup, openSettings, openReportDialog },
}
