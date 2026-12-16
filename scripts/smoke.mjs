import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { _electron } from 'playwright-core';
import { appArguments, profileArguments, appEnv, electron, electronVersion, root } from './code-oss.mjs';
import { makeFixtures } from './fixtures.mjs';

await mkdir(join(root, '.smoke'), { recursive: true });
const run = await mkdtemp(join(root, '.smoke', 'run-'));
const commentsOnly = process.argv.includes('--comments');
const files = await makeFixtures(join(run, 'documents'), { includeNote: commentsOnly || process.argv.includes('--threads') });
const editorWorkerOnly = process.argv.includes('--editor-worker');
const workerLink = 'https://example.invalid/pdfutl-worker';
if (editorWorkerOnly) await appendFile(files[0], `\n% ${workerLink}\n`);
const originalBytes = await Promise.all(files.map(file => readFile(file)));
const pinnedFolder = dirname(files[0]);
const archiveFolder = join(run, 'Archive');
const copyPath = join(run, 'review-copy.pdf');
const revisedComment = 'Second annotation version';
const profileComment = 'Saved only in the PDFutl profile';
const originalProfileComment = 'Draft from the annotation card';
const currentUser = userInfo().username;
const viewerOnly = process.argv.includes('--viewer');
const menusOnly = process.argv.includes('--menus');
const searchOnly = process.argv.includes('--search');
const statusOnly = process.argv.includes('--status') || process.argv.includes('--zoom');
const scrollbarsOnly = process.argv.includes('--scrollbars');
const navigatorOnly = process.argv.includes('--navigator');
const portableArg = process.argv.find(arg => arg.startsWith('--portable='));
if (portableArg && viewerOnly) throw new Error('Choose either --portable or --viewer');
const executable = portableArg ? resolve(portableArg.slice('--portable='.length)) : electron;
const isolatedPortable = portableArg && process.argv.includes('--isolated-profile');
const profile = portableArg && !isolatedPortable ? join(dirname(executable), 'data', 'user-data') : join(run, 'profile');
const launchEnv = portableArg ? { ...process.env } : appEnv;
if (portableArg) {
  for (const key of ['ELECTRON_RUN_AS_NODE', 'VSCODE_DEV', 'VSCODE_PORTABLE']) delete launchEnv[key];
}
const workbenchArgs = (docs = []) => isolatedPortable ? [...profileArguments(profile), '--skip-welcome', '--skip-release-notes', ...docs] : portableArg ? [...docs] : appArguments(profile, docs);
const args = viewerOnly
  ? [join(root, 'scripts', 'viewer-test-host.cjs'), files[0], copyPath, profile]
  : workbenchArgs(editorWorkerOnly ? [files[0]] : files);
if (process.argv.includes('--scaled-display')) args.unshift('--force-device-scale-factor=1.5');
let app = await launch(args);
let workbench;

try {
  assert.equal(await app.evaluate(() => process.versions.electron), electronVersion);
  console.log(`Electron ${electronVersion}`);
  workbench = await app.firstWindow({ timeout: 60_000 });
  workbench.setDefaultTimeout(25_000);
  if (!viewerOnly) {
    // At DOM inspection time a blank native window may already have flashed.
    await app.evaluate(({ app }) => {
      app.on('browser-window-created', (_, win) => {
        let painted = false;
        win.once('ready-to-show', () => { painted = true; });
        win.once('show', () => {
          win.pdfutlFirstShow = { painted, background: win.getBackgroundColor(), owned: !!win.getParentWindow() };
        });
      });
    });
  }
  workbench.on('pageerror', error => console.error('Renderer:', error.message));
  // The second command-line file can still take focus after the first tab appears.
  if (!viewerOnly) {
    for (const file of editorWorkerOnly ? [files[0]] : files) {
      await workbench.getByRole('tab').filter({ hasText: basename(file) }).first().waitFor({ timeout: 60_000 });
    }
  }
  if (viewerOnly) await verifyWithoutWorkbench(workbench);
  else if (menusOnly) {
    await workbench.locator('.tab').filter({ hasText: basename(files[0]) }).first().click();
    await verifyPdfMenus(workbench, await pdfFrame(workbench, basename(files[0])));
  } else if (process.argv.includes('--reveal')) {
    await verifyToolOverlap(workbench);
  } else if (process.argv.includes('--threads')) {
    await verifyThreadDialog(workbench);
  } else if (commentsOnly) {
    await verifyDocumentComments(workbench);
    workbench = await verifyCommentContextPreference(workbench);
  } else if (searchOnly) {
    const tab = workbench.locator('.tab').filter({ hasText: basename(files[0]) }).first();
    await tab.click();
    const frame = await pdfFrame(workbench, basename(files[0]));
    await verifySearchWindow(workbench, frame, tab);
    await tab.click();
    const original = await pdfFrame(workbench, basename(files[0]));
    await verifySearchScroll(original);
    await verifySearchPanel(original, tab);
    await verifySearchOptions(original);
    await closeSearch(original);
    await verifyFullscreen(original, tab);
  } else if (statusOnly) {
    await verifyStatusZoom(workbench);
  } else if (scrollbarsOnly) {
    await verifyPdfScrollbars(workbench);
  } else if (editorWorkerOnly) {
    await verifyTextEditorWorker(workbench);
  } else if (navigatorOnly) {
    await workbench.locator('.tab').filter({ hasText: basename(files[0]) }).first().click();
    const frame = await pdfFrame(workbench, basename(files[0]));
    await waitForImage(frame.locator('[data-pdf-page="1"]'));
    await verifyNavigatorSections(workbench);
    await app.evaluate(({ dialog }, folders) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: folders });
    }, [pinnedFolder, archiveFolder]);
    await verifyNavigator(workbench);
  } else {
    await verifyWithWorkbench(workbench);
    const readingPositions = await setReadingPositions(workbench);
    const layout = await tabLayout(workbench);
    await openLegacyWorkspace();
    await app.close();
    const openingsBeforeRestart = await recordedOpenings();
    workbench = undefined;
    await seedUntitledWorkspace();
    app = await launch(workbenchArgs());
    workbench = await app.firstWindow({ timeout: 60_000 });
    await verifyRestoredSession(workbench, layout);
    await verifyReadingPositions(workbench, readingPositions);
    await verifyProfileAnnotations(workbench, readingPositions.background.group);
    assert.deepEqual(await recordedOpenings(), openingsBeforeRestart, 'Restoring and activating PDF tabs does not record openings');
    await verifyRestoredTimeline(workbench, readingPositions.background.group);
    await verifyActivityFiles();
    for (const [index, file] of files.entries()) {
      assert.deepEqual(await readFile(file), originalBytes[index], 'Autosaving annotations preserves the original PDF bytes');
    }
    await unpinRestoredFolder(workbench);
  }
} catch (error) {
  if (workbench) {
    await workbench.screenshot({ path: join(run, 'failure.png') }).catch(() => {});
    for (const frame of workbench.frames()) {
      const messages = await frame.getByRole('alert').allTextContents().catch(() => []);
      if (messages.length) console.error(messages.join('\n'));
    }
  }
  console.error(`Smoke artifacts: ${run}`);
  throw error;
} finally {
  await app.close();
}

function launch(args) {
  return _electron.launch({ executablePath: executable, args, env: launchEnv, timeout: 60_000 });
}

async function verifyWithoutWorkbench(page) {
  await verifyFullscreen(page.mainFrame());
  await verifyPdf(page.mainFrame());
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('pdfutl-test-host', { type: 'exportPdf', requestId: 'viewer-smoke' });
  });
  await expectSavedPdf(page.mainFrame());
  await page.reload();
  await checkReopenedCopy(page.mainFrame());
  await page.screenshot({ path: join(run, 'viewer.png') });
  const revised = 'Revised PDF-native comment';
  const sidebar = page.getByRole('list', { name: 'Page comments' });
  const card = page.getByRole('region', { name: 'Comment card' });
  await sidebar.getByRole('button').filter({ hasText: 'Verified review comment' }).click();
  await card.getByRole('button', { name: 'Edit comment' }).click();
  await card.getByRole('textbox', { name: 'Comment text' }).fill(revised);
  await card.getByRole('button', { name: 'Save comment' }).click();
  await card.getByRole('textbox', { name: 'Comment text' }).waitFor({ state: 'hidden' });
  await card.getByText(revised, { exact: true }).waitFor();
  await page.reload();
  await openPageComments(page.mainFrame());
  await sidebar.getByRole('button').filter({ hasText: revised }).click();
  await card.getByText('Edited by Historical reviewer', { exact: true }).waitFor();
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('pdfutl-test-host', { type: 'exportPdf', requestId: 'viewer-editor-smoke' });
  });
  await expectSavedPdf(page.mainFrame());
  await page.reload();
  await openPageComments(page.mainFrame());
  await sidebar.getByRole('button').filter({ hasText: revised }).click();
  await card.getByText(currentUser, { exact: true }).first().waitFor();
  await card.getByText('Edited by Historical reviewer', { exact: true }).waitFor();
  console.log('An edit attributed to another user keeps its editor in a newly exported PDF');
}

async function chooseMenubarAction(workbench, menu, label) {
  const button = workbench.locator(`.menubar > .menubar-menu-button[aria-label="${menu}"]`);
  const dropdown = button.locator(':scope > .monaco-menu-container');
  await workbench.locator('.menubar-menu-button.open').waitFor({ state: 'hidden' });
  await button.press('ArrowDown');
  // A just-closed tool window can leave the native focus transfer in progress.
  await dropdown.waitFor({ timeout: 1500 }).catch(async () => {
    if (!await dropdown.isVisible()) await button.click();
  });
  const action = dropdown.getByText(label, { exact: true });
  await action.waitFor();
  // Code-OSS enables mouse-up actions after the menu opens.
  await workbench.waitForTimeout(120);
  await action.click();
  await dropdown.waitFor({ state: 'hidden' });
}

async function verifyPdfMenus(workbench, frame) {
  await waitForImage(frame.locator('[data-pdf-page="1"]'));
  const menuButtons = workbench.locator('.menubar > .menubar-menu-button');
  const headings = await menuButtons.evaluateAll(buttons => buttons
    .map(button => button.getAttribute('aria-label')).filter(label => label && label !== 'More'));
  assert.deepEqual(headings, ['File', 'Edit', 'View', 'Go', 'Annotations', 'Help']);
  await verifyEditorToolbar(workbench, frame, files[0]);

  const choose = (menu, label) => chooseMenubarAction(workbench, menu, label);

  const assertOpenFind = async popup => {
    const input = popup.getByRole('searchbox', { name: 'Find text' });
    await input.waitFor();
    await poll(async () => await input.evaluate(node => node.ownerDocument.activeElement === node),
      'Find opens the separate window and focuses the input');
  };

  await choose('Edit', 'Find');
  await assertOpenFind(await awaitSearchWindow(frame));
  await closeSearch(frame);
  await frame.locator('.preview').click({ position: { x: 2, y: 2 } });
  const popup = await openPdfTools(frame);
  const input = popup.getByRole('searchbox', { name: 'Find text' });
  await assertOpenFind(popup);
  await input.fill('LEDGER');
  await input.press('Enter');
  await popup.getByText('1 of 3', { exact: true }).waitFor();
  await choose('Edit', 'Find Next');
  await popup.getByText('2 of 3', { exact: true }).waitFor();
  await choose('Edit', 'Find Previous');
  await popup.getByText('1 of 3', { exact: true }).waitFor();
  await input.fill('');
  await closeSearch(frame);
  console.log('Edit > Find and Ctrl+F focus the same PDF search, and menu commands navigate its hits');

  const zoom = pdfZoomControls(workbench).getByRole('textbox', { name: 'Zoom percent' });
  await zoom.fill('125');
  await zoom.press('Enter');
  await poll(async () => await zoom.inputValue() === '125%', 'Set a distinct zoom before checking Actual Size');
  await choose('View', 'Actual Size (100%)');
  await poll(async () => await zoom.inputValue() === '100%', 'PDF actual size from View');
  await choose('View', 'PDF Zoom In');
  await poll(async () => Number.parseInt(await zoom.inputValue(), 10) > 100, 'PDF zoom increases from View');
  await choose('View', 'PDF Zoom Out');
  await poll(async () => await zoom.inputValue() === '100%', 'PDF zoom decreases from View');
  await choose('View', 'Fit Page');
  await closeSearch(frame);

  await choose('Go', 'Go to Page...');
  const pageInput = pdfPageControls(frame).getByRole('textbox', { name: 'Page number' });
  await pageInput.fill('2');
  await pageInput.press('Enter');
  await pdfPageControls(frame).getByRole('button', { name: 'Page 2 of 2. Go to page' }).waitFor();
  await jumpToPage(frame, 1);
  await frame.locator('.preview').focus();
  await workbench.keyboard.press('Control+g');
  await pageInput.waitFor();
  await pageInput.press('Escape');
  console.log('View zoom and Go > Go to Page use the active PDF controls');

  const comments = frame.getByRole('region', { name: 'Comments on current page' });
  await choose('Annotations', 'Comments on Current Page');
  await comments.waitFor();
  await choose('Annotations', 'Comments on Current Page');
  await comments.waitFor({ state: 'hidden' });

  await selectReviewText(frame, frame.locator('[data-pdf-page="1"]'), 44);
  await frame.getByRole('toolbar', { name: 'Highlight palette' }).waitFor();
  await choose('Annotations', 'Add Comment');
  await (await commentCard(frame)).getByRole('textbox', { name: 'Comment text' }).waitFor();
  await (await commentCard(frame)).getByRole('button', { name: 'Close comment card' }).click();
  await selectReviewText(frame, frame.locator('[data-pdf-page="1"]'), 44);
  await frame.getByRole('toolbar', { name: 'Highlight palette' }).waitFor();
  await choose('Annotations', 'Highlight Selection');
  await poll(async () => !(await frame.getByRole('toolbar', { name: 'Highlight palette' }).isVisible()),
    'Marking from the menu consumes the PDF selection');
  await frame.getByRole('button', { name: 'Save PDF copy…' }).waitFor();
  await workbench.bringToFront();
  await choose('View', 'PDF Timeline');
  const timeline = await openTimeline(workbench);
  const recorded = label => timeline.getByRole('treeitem').filter({ has: workbench.getByText(label, { exact: true }) });
  await revealTimelineItem(timeline, recorded('Highlight added'));
  await choose('Edit', 'Undo');
  await revealTimelineItem(timeline, recorded('Undo · Highlight added'));
  await closeSearch(frame);
  console.log('Annotations menu opens current-page comments and reuses the selection palette and comment card');
}

async function verifyWithWorkbench(workbench) {
  await app.evaluate(({ dialog }, { destination, folders, reopen }) => {
    const targets = [reopen, destination];
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: destination });
    dialog.showOpenDialog = async (windowOrOptions, options = windowOrOptions) => ({
      canceled: false, filePaths: options.properties.includes('openDirectory') ? folders : [targets.shift() ?? destination],
    });
  }, { destination: copyPath, folders: [pinnedFolder, archiveFolder], reopen: files[1] });

  const tab = name => workbench.locator('.editor-group-container .tab').filter({ hasText: name });
  const activeTab = name => tab(name).and(workbench.locator('.editor-group-container.active .tab.active'));
  const groups = () => workbench.locator('.editor-group-container:not(.empty)').evaluateAll(nodes => nodes.map(node => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return { x, y, width, height };
  }).filter(box => box.width > 0 && box.height > 0));

  await tab(basename(files[0])).first().waitFor();
  await tab(basename(files[1])).first().waitFor();
  await verifyPdfOrder(workbench, [files[1], files[0]]);
  await tab(basename(files[0])).first().click();
  const initialPdf = await pdfFrame(workbench, basename(files[0]));
  await verifyDarcula(workbench, initialPdf);
  await verifyFullscreen(initialPdf, tab(basename(files[0])).first());
  await verifyAnnotationUndo(workbench);
  const reopenedName = basename(files[1]);
  const reopenedTab = tab(reopenedName).first();
  await reopenedTab.click();
  await waitForImage((await pdfFrame(workbench, reopenedName)).locator('[data-pdf-page="1"]'));
  const openingTimeline = await openTimeline(workbench);
  const openingRows = openingTimeline.getByRole('treeitem').filter({ has: workbench.getByText('Opened', { exact: true }) });
  await openingRows.waitFor();
  await reopenedTab.hover();
  await reopenedTab.locator('.tab-actions .action-label').click();
  await reopenedTab.waitFor({ state: 'hidden' });
  await workbench.keyboard.press('Control+o');
  await reopenedTab.waitFor();
  const second = await pdfFrame(workbench, reopenedName);
  await waitForImage(second.locator('[data-pdf-page="1"]'));
  await poll(async () => await openingRows.count() === 2, 'Timeline shows both successful openings of an unchanged PDF');
  console.log('Timeline records initial and repeated PDF openings even without edits');
  await verifySinglePageSearch(second);
  await addProfileAnnotations(workbench, second);
  await tab(basename(files[0])).first().click();
  await waitForImage((await pdfFrame(workbench, basename(files[0]))).locator('[data-pdf-page="1"]'));
  console.log('Two local PDFs opened from CLI');
  await assertDocumentLayout(workbench);
  await verifyNavigator(workbench);
  await verifyIndependentZoom(workbench, await pdfFrame(workbench, basename(files[0])));
  await verifyOutline(workbench);
  const timeline = await openTimeline(workbench);
  await verifyTimelineActionsOnly(timeline);

  await splitTab(activeTab(basename(files[0])), workbench, 'Right');
  await poll(async () => (await groups()).length === 2, 'Two editor groups after Split Right');
  const right = await groups();
  assert.equal(Math.round(right[0].y), Math.round(right[1].y));
  assert.notEqual(Math.round(right[0].x), Math.round(right[1].x));
  await verifySplitFrame(workbench, 'vertical');
  const leftPdf = await pdfFrame(workbench, basename(files[0]), 0);
  const rightPdf = await pdfFrame(workbench, basename(files[0]), 1);
  await tabInGroup(workbench, 0, basename(files[0])).click();
  await verifyPageIndicatorPosition(leftPdf);
  await jumpToPage(leftPdf, 1);
  await tabInGroup(workbench, 1, basename(files[0])).click();
  await verifyPageIndicatorPosition(rightPdf);
  await jumpToPage(rightPdf, 2);
  assert.equal(await leftPdf.locator('.preview').getAttribute('data-current-page'), '1');
  console.log('Each split PDF displays and navigates with its own page indicator');
  console.log('Split right');

  await splitTab(activeTab(basename(files[0])), workbench, 'Down');
  await poll(async () => (await groups()).length === 3, 'Three editor groups after Split Down');
  const down = await groups();
  assert.ok(new Set(down.map(box => Math.round(box.y))).size > 1);
  await verifySplitFrame(workbench, 'horizontal');
  console.log('Split down');
  await workbench.screenshot({ path: join(run, 'split.png') });

  const selectedTab = activeTab(basename(files[0]));
  await selectedTab.dblclick();
  await poll(async () => {
    const boxes = await groups();
    return boxes.length === 1 && boxes[0].width > Math.max(...down.map(box => box.width));
  }, 'Double-click maximizes only the active editor group');
  assert.equal(await workbench.locator('.pdfutl-split-editor-frame:visible').count(), 0);
  await selectedTab.dblclick();
  await poll(async () => (await groups()).length === 3, 'Double-click restores editor groups');
  console.log('Maximize and restore by tab double-click');

  await selectedTab.dblclick();
  const frame = await pdfFrame(workbench, basename(files[0]));
  await verifyPageIndicator(frame);
  await verifySearchPanel(frame, selectedTab);
  await verifyPdf(frame);
  await verifyTimelineActionsOnly(timeline);
  assert.equal((await recordedOpenings()).filter(record => relative(files[0], record.resource) === '').length, 1,
    'Split panes, tab switches and PDF navigation do not create extra openings');
  assert.equal(await frame.getByRole('button', { name: 'Save PDF copy' }).count(), 0);
  const versions = timeline.getByRole('treeitem', { name: /review-copy\.pdf/ });
  await chooseMenubarAction(workbench, 'File', 'Save PDF Copy with Annotations…');
  await expectSavedPdf(frame);
  await revealTimelineItem(timeline, versions.filter({ has: workbench.getByText(`v1 · ${currentUser}`, { exact: true }) }));
  await pdfZoomControls(workbench).getByRole('button', { name: 'Fit page' }).click();
  await closeSearch(frame);
  await addReviewComment(frame, frame.locator('[data-pdf-page="1"]'), 96, revisedComment);
  await frame.locator('.preview').focus();
  await workbench.keyboard.press('Control+Shift+s');
  await expectSavedPdf(frame);
  await revealTimelineItem(timeline, versions.filter({ has: workbench.getByText(`v2 · ${currentUser}`, { exact: true }) }));
  await verifyTimelineTimestamp(workbench, timeline, versions);
  console.log('Timeline updates after each save, including an overwrite of the exported PDF');
  await verifyAnnotationEvents(workbench, frame, timeline);
  await chooseMenubarAction(workbench, 'File', 'Open File...');
  await tab(basename(copyPath)).first().waitFor();
  await checkReopenedCopy(await pdfFrame(workbench, basename(copyPath)));
  await (await pdfFrame(workbench, basename(copyPath))).getByText(revisedComment, { exact: true }).waitFor();
  await assertDocumentLayout(workbench);
  await workbench.screenshot({ path: join(run, 'code-oss.png') });
  await activeTab(basename(copyPath)).dblclick();
  await poll(async () => (await groups()).length === 3, 'Three visible groups before restart');
}

async function verifyDarcula(workbench, pdf) {
  const workbenchPalette = await workbench.locator('.monaco-workbench').evaluate(node => {
    const style = getComputedStyle(node);
    return ['sideBar-background', 'tab-activeBorder', 'statusBar-noFolderBackground', 'icon-foreground']
      .map(name => style.getPropertyValue('--vscode-' + name).trim());
  });
  assert.deepEqual(workbenchPalette.slice(0, 3), ['#242424', '#0c7d9d', 'rgba(255, 255, 255, 0.1)']);
  assert.ok(workbenchPalette[3], 'Darcula resolves an icon foreground through Code-OSS');
  assert.deepEqual(await pdf.locator('.stage').evaluate(() => [
    document.body.dataset.vscodeThemeId,
    getComputedStyle(document.documentElement).backgroundColor,
    getComputedStyle(document.querySelector('.page-paper')).backgroundColor,
  ]), ['PDFutl Darcula', 'rgb(36, 36, 36)', 'rgb(255, 255, 255)']);
  console.log('Darcula is the default for the workbench and PDF chrome, with the original PDF paper color');
}

async function verifyFullscreen(frame, tab) {
  const page = frame.page();
  const preview = frame.locator('.preview');
  const titlebar = page.locator('.monaco-workbench .part.titlebar');
  const titlebarWasVisible = tab && await titlebar.isVisible();
  const mode = async active => poll(async () => await preview.getAttribute('data-fullscreen') === String(active), `PDF fullscreen is ${active}`);
  await waitForImage(frame.locator('[data-pdf-page="1"]'));
  await (tab ?? preview).focus();
  await page.keyboard.press('F11');
  await mode(true);
  if (titlebarWasVisible) await titlebar.waitFor({ state: 'hidden' });
  await poll(async () => {
    const native = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(window => window.isFullScreen()));
    const box = await preview.boundingBox();
    const [width, height] = await page.evaluate(() => [innerWidth, innerHeight]);
    const footer = tab ? await page.locator('.part.statusbar').boundingBox() : null;
    const documentBottom = footer?.y ?? height;
    return native && box && Math.abs(box.x) <= 1 && Math.abs(box.y) <= 1 &&
      Math.abs(box.width - width) <= 1 && Math.abs(box.height - documentBottom) <= 1;
  }, 'The PDF reaches the status bar in native fullscreen');
  if (tab) {
    await pdfZoomControls(page).getByRole('button', { name: 'Fit page' }).click();
    await preview.focus();
    await page.keyboard.press('Control+Shift+F11');
    await frame.locator('.viewer[data-clean-reading="true"]').waitFor();
    const popup = await findInPdf(frame, 'LEDGER');
    await popup.getByText(/^[123] of 3$/).waitFor();
    assert.equal(await frame.locator('.viewer').getAttribute('data-clean-reading'), 'true');
    await mode(true);
    await closeSearch(frame);
    await preview.focus();
    await page.keyboard.press('Control+Shift+F11');
    await frame.locator('.viewer[data-clean-reading="false"]').waitFor();
  }
  await preview.focus();
  await page.keyboard.press('Escape');
  await mode(false);
  if (titlebarWasVisible) await titlebar.waitFor();
  await preview.focus();
  await page.keyboard.press('F11');
  await mode(true);
  await page.keyboard.press('F11');
  await mode(false);
  console.log('F11 fills the native window and Escape returns to the editor');
}

async function verifyAnnotationUndo(workbench) {
  const file = join(run, 'undo-review.pdf');
  const name = basename(file);
  const original = 'Comment before undo';
  const revised = 'Comment edit to undo';
  await copyFile(files[0], file);
  await app.evaluate(({ dialog }, path) => {
    globalThis.pdfutlSmokeOpenDialog = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, file);

  const tab = workbench.locator('.editor-group-container .tab').filter({ hasText: name });
  const open = async () => {
    await workbench.keyboard.press('Control+o');
    await tab.waitFor();
    return pdfFrame(workbench, name);
  };
  const close = async () => {
    await tab.hover();
    await tab.locator('.tab-actions .action-label').click();
    await tab.waitFor({ state: 'hidden' });
  };
  try {
    const frame = await open();
    await verifyPdfOrder(workbench, [file, files[1], files[0]]);
    await tab.focus();
    await workbench.keyboard.press('Control+Shift+PageDown');
    await verifyPdfOrder(workbench, [files[1], file, files[0]]);
    console.log('New PDFs open first in their group and Open Editors, and manual moves update both');
    const page = frame.locator('[data-pdf-page="1"]');
    await selectReviewText(frame, page, 44);
    await frame.getByRole('button', { name: 'Highlight blue' }).click();
    const timeline = await openTimeline(workbench);
    const event = label => timeline.getByRole('treeitem').filter({ has: workbench.getByText(label, { exact: true }) });
    await revealTimelineItem(timeline, event('Highlight added'));
    const box = await page.boundingBox();
    const textPoint = { x: box.x + 60 * box.width / 440, y: box.y + 44 * box.width / 440 };
    await workbench.mouse.click(textPoint.x, textPoint.y);
    let card = await commentCard(frame);
    await card.getByRole('button', { name: 'Add comment' }).waitFor();
    await frame.locator('.preview').focus();
    await workbench.keyboard.press('Control+z');
    await revealTimelineItem(timeline, event('Undo · Highlight added'));
    await workbench.mouse.click(textPoint.x, textPoint.y);
    assert.ok(card.page().isClosed() || !(await card.isVisible()), 'Ctrl+Z removes the highlight from the PDF');

    await addReviewComment(frame, page, 96, original);
    card = await commentCard(frame);
    await card.getByRole('button', { name: 'Edit comment' }).click();
    const field = card.getByRole('textbox', { name: 'Comment text' });
    await field.press('End');
    await card.page().keyboard.insertText(' draft');
    await field.press('Control+z');
    assert.equal(await field.inputValue(), original, 'Ctrl+Z in a draft undoes text input');
    await field.fill(revised);
    await card.getByRole('button', { name: 'Save comment' }).click();
    await card.getByText(revised, { exact: true }).waitFor();

    await chooseMenubarAction(workbench, 'Edit', 'Undo');
    await revealTimelineItem(timeline, event(`Undo · Comment edited · ${revised}`));
    const comments = await openPageComments(frame);
    await comments.getByText(original, { exact: true }).waitFor();
    assert.equal(await comments.getByText(revised, { exact: true }).count(), 0, 'Edit → Undo restores the earlier comment');
    await closePageComments(frame);

    await frame.locator('.preview').focus();
    const keyboard = await workbench.context().newCDPSession(workbench);
    try {
      await keyboard.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', modifiers: 2, code: 'KeyZ', key: 'я', windowsVirtualKeyCode: 0 });
      await keyboard.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, code: 'KeyZ', key: 'я', windowsVirtualKeyCode: 0 });
    } finally {
      await keyboard.detach();
    }
    const undoneComment = event(`Undo · Comment added · ${original}`);
    await revealTimelineItem(timeline, undoneComment);
    await undoneComment.click();
    await verifyVisibleFragment(frame, 1);
    await close();

    const reopened = await open();
    const restoredComments = await openPageComments(reopened);
    await restoredComments.getByText('No comments on this page.').waitFor();
    assert.equal(await reopened.getByRole('button', { name: 'Open comment' }).count(), 0);
    await revealTimelineItem(timeline, event(`Comment added · ${original}`));
    await revealTimelineItem(timeline, undoneComment);
    await close();
    console.log('Ctrl+Z, including Cyrillic, and Edit → Undo revert PDF annotations and keep both Timeline events after reopening');
  } finally {
    await app.evaluate(({ dialog }) => {
      dialog.showOpenDialog = globalThis.pdfutlSmokeOpenDialog;
      delete globalThis.pdfutlSmokeOpenDialog;
    });
  }
}

async function addProfileAnnotations(workbench, frame) {
  const page = frame.locator('[data-pdf-page="1"]');
  await selectReviewText(frame, page, 44);
  const palette = frame.getByRole('toolbar', { name: 'Highlight palette' });
  for (const color of ['yellow', 'blue', 'pink', 'purple']) await palette.getByRole('button', { name: `Highlight ${color}` }).waitFor();
  await palette.getByRole('button', { name: 'Comment on selection' }).click();
  let card = await commentCard(frame);
  await card.getByText(currentUser, { exact: true }).first().waitFor();
  await card.getByRole('textbox', { name: 'Comment text' }).fill(originalProfileComment);
  await card.getByRole('button', { name: 'Add comment' }).click();
  await card.getByText(originalProfileComment, { exact: true }).waitFor();
  await card.getByRole('button', { name: 'Close comment card' }).click();
  await frame.getByRole('button', { name: /^Open comment ·/ }).click();
  card = await commentCard(frame);
  await card.getByRole('button', { name: 'Edit comment' }).click();
  await card.getByRole('textbox', { name: 'Comment text' }).fill(profileComment);
  await card.getByRole('button', { name: 'Save comment' }).click();
  await card.getByText(profileComment, { exact: true }).waitFor();
  await card.getByRole('button', { name: 'Close comment card' }).click();
  await selectReviewText(frame, page, 96);
  await palette.getByRole('button', { name: 'Highlight purple' }).click();
  const timeline = await openTimeline(workbench);
  for (const label of [/Comment added/, /Comment edited/, /Highlight added/]) {
    await revealTimelineItem(timeline, timeline.getByRole('treeitem', { name: label }).filter({ hasText: currentUser }));
  }
  const marker = frame.getByRole('button', { name: /^Open comment ·/ });
  assert.equal(await marker.count(), 1, 'A highlight without a comment leaves no comment badge');
  const markerBox = await marker.boundingBox();
  const pageBox = await page.boundingBox();
  assert.ok(markerBox && pageBox && markerBox.height === 16 && markerBox.width === 18 &&
    markerBox.x > pageBox.x && markerBox.x < pageBox.x + pageBox.width,
    'The page contains the compact comment badge');
  await frame.page().mouse.click(pageBox.x + 58 * pageBox.width / 440, pageBox.y + 96 * pageBox.width / 440);
  card = await commentCard(frame);
  await card.getByRole('button', { name: 'Add comment' }).click();
  await card.getByRole('button', { name: 'Cancel' }).click();
  await card.getByRole('button', { name: 'Close comment card' }).click();
  assert.equal(await marker.count(), 1);
  console.log('Contextual palette and card create and edit attributed annotations without exporting the PDF');
}

async function verifyProfileAnnotations(workbench, group) {
  const frame = await pdfFrame(workbench, basename(files[1]), group);
  const notes = (await openPageComments(frame)).getByRole('list', { name: 'Page comments' });
  await notes.getByText(profileComment, { exact: true }).waitFor();
  assert.equal(await notes.getByText(originalProfileComment, { exact: true }).count(), 0);
  assert.equal(await notes.getByRole('button').count(), 1);
  await notes.getByText(currentUser, { exact: true }).waitFor();
  await notes.getByRole('button').filter({ hasText: profileComment }).click();
  let card = await commentCard(frame);
  await card.getByText(profileComment, { exact: true }).waitFor();
  await card.getByText(currentUser, { exact: true }).first().waitFor();
  const timeline = await openTimeline(workbench);
  for (const label of [/Comment added/, /Comment edited/, /Highlight added/]) {
    await revealTimelineItem(timeline, timeline.getByRole('treeitem', { name: label }).filter({ hasText: currentUser }));
  }
  await workbench.screenshot({ path: join(run, 'annotations-restored.png') });
  console.log('The comment and highlight were restored without a PDF copy or duplicate Timeline events');
}

async function verifySplitFrame(workbench, direction) {
  const grid = workbench.locator('.part.editor .pdfutl-editor-split-grid');
  const { x, y, gap, borders, sidebarColor } = await grid.evaluate((element, orientation) => {
    const vertical = orientation === 'vertical';
    const groupElements = [...element.querySelectorAll('.pdfutl-split-editor-frame')].filter(group => group.checkVisibility());
    const groups = groupElements.map(group => ({ box: group.getBoundingClientRect(), style: getComputedStyle(group) }));
    for (const first of groups) {
      for (const second of groups) {
        const start = vertical ? first.box.right : first.box.bottom;
        const end = vertical ? second.box.left : second.box.top;
        const distance = end - start;
        const overlapStart = Math.max(vertical ? first.box.top : first.box.left, vertical ? second.box.top : second.box.left);
        const overlapEnd = Math.min(vertical ? first.box.bottom : first.box.right, vertical ? second.box.bottom : second.box.right);
        if (distance < 0 || distance > 10 || overlapEnd - overlapStart < 100) continue;
        const across = (start + end) / 2;
        const along = (overlapStart + overlapEnd) / 2;
        return {
          x: vertical ? across : along,
          y: vertical ? along : across,
          gap: distance,
          borders: [first.style.borderTopWidth, second.style.borderTopWidth, first.style.borderTopColor, second.style.borderTopColor],
          sidebarColor: getComputedStyle(document.querySelector('.part.sidebar')).borderTopColor,
        };
      }
    }
    throw new Error('Could not find adjacent split editor frames');
  }, direction);
  assert.equal(gap, 2);
  assert.deepEqual(borders, ['1px', '1px', sidebarColor, sidebarColor]);
  await workbench.mouse.move(x, y);
  const sashHighlighted = state => workbench.evaluate(({ x, y, direction, state }) => {
    const sash = document.elementFromPoint(x, y)?.closest('.monaco-sash');
    if (!sash?.classList.contains(direction) || !sash.classList.contains(state)) return false;
    const accent = document.createElement('div');
    accent.style.color = 'var(--vscode-sash-hoverBorder)';
    sash.append(accent);
    const accentColor = getComputedStyle(accent).color;
    accent.remove();
    return getComputedStyle(sash, '::before').backgroundColor === accentColor;
  }, { x, y, direction, state });
  await poll(() => sashHighlighted('hover'), 'Split sash uses native highlight on hover');
  await workbench.mouse.down();
  await poll(() => sashHighlighted('active'), 'Split sash keeps native highlight while dragging');
  await workbench.mouse.up();
  await workbench.mouse.move(350, 10);
  console.log(direction + ' split has a 2 px gap and native borders and sash highlight');
}

async function openTimeline(workbench) {
  const header = workbench.locator('.part.sidebar .pane-header').filter({
    has: workbench.getByRole('heading', { name: 'Timeline', exact: true }),
  });
  await header.waitFor();
  if (await header.getAttribute('aria-expanded') === 'false') await header.click();
  return header.locator('..');
}

async function revealTimelineItem(timeline, item) {
  if (await item.isVisible()) return;
  const list = timeline.locator('.monaco-list').first();
  const more = timeline.getByRole('treeitem', { name: /Load more/ });
  // The latest entries may arrive while the virtual list is being scrolled.
  for (let pass = 0; pass < 3; pass++) {
    await list.press('Home');
    if (await item.waitFor({ timeout: 800 }).then(() => true, () => false)) return;
    let lastFocus;
    for (let step = 0; step < 36; step++) {
      if (await item.isVisible()) return;
      if (await more.isVisible()) {
        await more.click();
        lastFocus = undefined;
      } else {
        await list.press('PageDown');
        const focus = await list.getAttribute('aria-activedescendant');
        if (focus && focus === lastFocus) break;
        lastFocus = focus;
      }
      await new Promise(resolve => setTimeout(resolve, 80));
    }
  }
  await item.waitFor();
}

async function verifyTimelineActionsOnly(timeline) {
  assert.equal(await timeline.getByRole('treeitem', { name: /^(Closed|Searched|Viewed page)\b/ }).count(), 0,
    'Closing, viewing and searching stay out of Timeline');
}

async function verifyTimelineTimestamp(workbench, timeline, versions) {
  const newest = versions.filter({ has: workbench.getByText(`v2 · ${currentUser}`, { exact: true }) });
  await revealTimelineItem(timeline, newest);
  const suffix = newest.locator('.pdfutl-timeline-now');
  await suffix.waitFor();
  assert.equal(await suffix.textContent(), ' (now)');
  const rightEdges = await timeline.locator('.pdfutl-timeline-event .timeline-timestamp:visible')
    .evaluateAll(elements => elements.map(element => element.getBoundingClientRect().right));
  assert.ok(Math.max(...rightEdges) - Math.min(...rightEdges) <= 1, 'Timeline timestamps align on the right');
  const date = newest.locator('.pdfutl-timeline-date');
  const sidebar = workbench.locator('.part.sidebar');
  const originalWidth = (await sidebar.boundingBox()).width;

  // Going past the sidebar's minimum snaps it closed.
  await moveSidebarDivider(workbench, Math.round(172 - originalWidth));
  await poll(async () => ((await sidebar.boundingBox())?.width ?? Infinity) <= 175, 'Navigator stays visible near its minimum width');
  await suffix.waitFor({ state: 'hidden' });
  assert.equal(await date.evaluate(element => {
    const { left, right, width } = element.getBoundingClientRect();
    const label = element.closest('.monaco-icon-label').getBoundingClientRect();
    return width > 0 && left >= label.left && right <= label.right && label.right - right < 8;
  }), true, 'Full timestamp remains visible at the right edge of the narrow navigator');
  await workbench.screenshot({ path: join(run, 'timeline-narrow.png') });

  const narrowWidth = (await sidebar.boundingBox()).width;
  await moveSidebarDivider(workbench, originalWidth - narrowWidth);
  await poll(async () => Math.abs((await sidebar.boundingBox()).width - originalWidth) < 2, 'Navigator returns to its original width');
  await suffix.waitFor();
  await suffix.waitFor({ state: 'detached', timeout: 35_000 });
  await date.waitFor();
  assert.match((await newest.locator('.timeline-timestamp').textContent()).trim(), /^\d{2}\.\d{2}\.\d{2} \d{2}:\d{2}:\d{2}$/);
  console.log('Timeline timestamps stay visible in the narrow navigator and (now) expires without a refresh');
}

async function moveSidebarDivider(workbench, offset) {
  await workbench.mouse.move(350, 10);
  const { x, y } = await workbench.evaluate(() => {
    const sidebar = document.querySelector('.part.sidebar').getBoundingClientRect();
    const editor = document.querySelector('.part.editor').getBoundingClientRect();
    for (const fraction of [0.5, 0.25, 0.75]) {
      const y = Math.round(sidebar.top + sidebar.height * fraction);
      for (let x = Math.floor(sidebar.right) - 2; x <= Math.ceil(editor.left) + 2; x++) {
        if (document.elementFromPoint(x, y)?.closest('.monaco-sash.vertical')) return { x, y };
      }
    }
    throw new Error('Could not find the navigator sash');
  });
  await workbench.mouse.move(x, y);
  await workbench.mouse.down();
  await workbench.mouse.move(x + offset, y, { steps: 8 });
  await workbench.mouse.up();
  await workbench.mouse.move(350, 10);
}

async function verifyRestoredTimeline(workbench, group) {
  const timeline = await openTimeline(workbench);
  const versions = timeline.getByRole('treeitem', { name: /review-copy\.pdf/ });
  const original = tabInGroup(workbench, group, basename(files[0]));
  await original.click();
  const first = versions.filter({ has: workbench.getByText(`v1 · ${currentUser}`, { exact: true }) });
  const second = versions.filter({ has: workbench.getByText(`v2 · ${currentUser}`, { exact: true }) });
  await revealTimelineItem(timeline, first);
  await revealTimelineItem(timeline, second);
  await verifyTimelineActionsOnly(timeline);

  await tabInGroup(workbench, group, basename(files[1])).click();
  await first.waitFor({ state: 'hidden' });
  assert.equal(await versions.count(), 0);
  await verifyTimelineActionsOnly(timeline);

  await original.click();
  await revealTimelineItem(timeline, first);
  await first.click();
  const previous = await pdfFrame(workbench, basename(copyPath), group);
  await checkReopenedCopy(previous);
  assert.equal(await previous.getByText(revisedComment, { exact: true }).count(), 0);

  // The timeline remains available when an archived copy becomes the active document.
  const copies = tabInGroup(workbench, group, basename(copyPath));
  const count = await copies.count();
  await revealTimelineItem(timeline, second);
  await second.click();
  await poll(async () => (await copies.count()) === count + 1, 'Open the second archived PDF as its own tab');
  const newest = await pdfFrame(workbench, basename(copyPath), group);
  await checkReopenedCopy(newest);
  await newest.getByText(revisedComment, { exact: true }).waitFor();
  await verifyNativeCommentUndo(workbench, newest, timeline);
  await verifyTimelineActionsOnly(timeline);
  await workbench.screenshot({ path: join(run, 'timeline.png') });
  console.log('Timeline restored after restart and opened both exact saved versions with their annotations');
  await verifyRestoredAnnotationEvents(workbench, timeline);
}

async function verifyNativeCommentUndo(workbench, frame, timeline) {
  const edited = 'Temporary edit of a native PDF comment';
  const panel = await openPageComments(frame);
  await panel.getByRole('button').filter({ hasText: revisedComment }).click();
  let card = await commentCard(frame);
  await card.getByRole('button', { name: 'Edit comment' }).click();
  await card.getByRole('textbox', { name: 'Comment text' }).fill(edited);
  await card.getByRole('button', { name: 'Save comment' }).click();
  await card.getByText(edited, { exact: true }).waitFor();
  await frame.locator('.preview').focus();
  await workbench.keyboard.press('Control+z');
  const undone = timeline.getByRole('treeitem').filter({
    has: workbench.getByText(`Undo · Comment edited · ${edited}`, { exact: true }),
  });
  await revealTimelineItem(timeline, undone);
  await (await openPageComments(frame)).getByText(revisedComment, { exact: true }).waitFor();
}

async function verifyAnnotationEvents(workbench, frame, timeline) {
  const comments = timeline.getByRole('treeitem', { name: /Comment added/ });
  const first = comments.filter({ hasText: 'Verified review comment' });
  const second = comments.filter({ hasText: revisedComment });
  await closeSearch(frame);
  await findInPdf(frame, 'Third LEDGER detail');
  await frame.locator('.preview[data-current-page="2"]').waitFor();
  await closeSearch(frame);
  await selectReviewText(frame, frame.locator('[data-pdf-page="2"]'), 44);
  await frame.getByRole('button', { name: 'Highlight yellow', exact: true }).click();
  const highlight = timeline.getByRole('treeitem', { name: /Highlight added/ }).filter({ hasText: 'Page 2' });
  const empty = await openPageComments(frame);
  await empty.getByText('No comments on this page.').waitFor();
  await closePageComments(frame);
  await revealTimelineItem(timeline, first);
  await first.click();
  const firstPosition = await verifyVisibleFragment(frame, 1);
  await revealTimelineItem(timeline, second);
  await second.click();
  const secondPosition = await verifyVisibleFragment(frame, 1, firstPosition);
  assert.ok(secondPosition > firstPosition + 25, 'Comments on the same page point to different lines');
  await openPageComments(frame);
  const entries = frame.getByRole('list', { name: 'Page comments' });
  await entries.getByText('Verified review comment', { exact: true }).waitFor();
  await entries.getByText(revisedComment, { exact: true }).waitFor();
  assert.equal(await entries.getByText(currentUser, { exact: true }).count(), 2);
  await closePageComments(frame);
  await closeSearch(frame);
  await revealTimelineItem(timeline, highlight);
  await highlight.click();
  await verifyVisibleFragment(frame, 2);
  await workbench.screenshot({ path: join(run, 'timeline-fragment.png') });
  console.log('Timeline records comments and an unsaved highlight and navigates to the exact text on both pages');
}

async function verifyRestoredAnnotationEvents(workbench, timeline) {
  const originalTabs = workbench.locator('.editor-group-container .tab').filter({ hasText: basename(files[0]) });
  for (let count = await originalTabs.count(); count > 0; count--) {
    const tab = originalTabs.first();
    await tab.hover();
    await tab.locator('.tab-actions .action-label').click();
    await poll(async () => (await originalTabs.count()) < count, 'Close an original PDF tab');
  }
  const highlight = timeline.getByRole('treeitem', { name: /Highlight added/ }).filter({ hasText: 'Page 2' });
  await revealTimelineItem(timeline, highlight);
  await highlight.click();
  const original = await pdfFrame(workbench, basename(files[0]));
  await verifyVisibleFragment(original, 2);
  const empty = await openPageComments(original);
  await empty.getByText('No comments on this page.').waitFor();
  await jumpToPage(original, 1);
  const notes = empty.getByRole('list', { name: 'Page comments' });
  await notes.getByText('Verified review comment', { exact: true }).waitFor();
  await notes.getByText(revisedComment, { exact: true }).waitFor();
  assert.equal(await notes.getByRole('button').count(), 2);
  console.log('A restored Timeline event opens a closed original PDF directly at its marked fragment');
}

function historyDirectory() {
  return join(profile, 'User', 'globalStorage', 'pdfutl.pdfutl-viewer', 'saved-pdf-copies');
}

async function recordedOpenings() {
  const directory = historyDirectory();
  const names = (await readdir(directory)).filter(file => file.startsWith('activity-') && file.endsWith('.json')).sort();
  return Promise.all(names.map(async file => JSON.parse(await readFile(join(directory, file), 'utf8'))));
}

async function verifyActivityFiles() {
  const directory = historyDirectory();
  const names = (await readdir(directory)).filter(file => file.endsWith('.json'));
  const records = await Promise.all(names.map(async file => JSON.parse(await readFile(join(directory, file), 'utf8'))));
  assert.ok(records.length > 0 && records.every(record => record.user === currentUser));
  for (const kind of ['view', 'opened', 'comment', 'commentEdited', 'highlight', 'undo']) {
    assert.ok(records.some(record => record.activity?.kind === kind), `Persisted an attributed ${kind} event`);
  }
  const originalOperations = new Set(records.filter(record => record.activity?.kind !== 'undo').map(record => record.id));
  assert.equal(records.filter(record => record.activity?.kind === 'undo' &&
    originalOperations.has(record.activity.operationId)).length, 4, 'Every undo points to its original persisted operation');
  assert.ok((await recordedOpenings()).every(record => record.activity?.kind === 'opened'),
    'The only file interaction written to Timeline is opening');
  const snapshots = records.filter(record => record.exported);
  assert.equal(snapshots.length, 2);
  const marks = records.flatMap(record => record.highlights ?? []);
  assert.ok(marks.some(mark => mark.color.toLowerCase() === '#c4a4ff'));
  assert.ok(marks.every(mark => mark.attribution?.author === currentUser));
  assert.ok(marks.some(mark => mark.contents === profileComment && mark.attribution.modifiedBy === currentUser));
  console.log('The Windows user is recorded on PDF history entries, including view positions, colors and edits');
}

async function verifyVisibleFragment(frame, pageNumber, previousPosition) {
  const marker = frame.locator('[data-pdf-page="' + pageNumber + '"] .timeline-fragment');
  await marker.waitFor();
  let position;
  await poll(async () => {
    if (await frame.locator('.preview').getAttribute('data-current-page') !== String(pageNumber)) return false;
    position = await marker.evaluate(element => {
      const box = element.getBoundingClientRect();
      const stage = element.closest('.stage').getBoundingClientRect();
      const paper = element.closest('.page-paper').getBoundingClientRect();
      return box.top + box.height / 2 >= stage.top && box.top + box.height / 2 <= stage.bottom
        ? 590 * Number.parseFloat(element.style.top) / paper.height : undefined;
    });
    return position !== undefined && (previousPosition === undefined || Math.abs(position - previousPosition) > 1);
  }, 'The Timeline fragment is visible on page ' + pageNumber);
  return position;
}

async function verifyOutline(workbench) {
  const header = workbench.locator('.part.sidebar .pane-header').filter({ has: workbench.getByRole('heading', { name: 'Outline', exact: true }) });
  const outline = header.locator('..');
  const section = outline.getByRole('treeitem', { name: 'Annual review', exact: true });
  const detail = outline.getByRole('treeitem', { name: 'Ledger detail', exact: true });
  const tab = name => workbench.locator('.editor-group-container .tab').filter({ hasText: name }).first();

  await header.click();
  await section.waitFor();
  if (await section.getAttribute('aria-expanded') === 'false') await section.locator('.monaco-tl-twistie').click();
  await detail.waitFor();
  assert.equal(Number(await detail.getAttribute('aria-level')), Number(await section.getAttribute('aria-level')) + 1);
  const frame = await pdfFrame(workbench, basename(files[0]));
  await detail.click();
  await frame.locator('.preview[data-current-page="2"]').waitFor();
  await waitForImage(frame.locator('[data-pdf-page="2"]'));
  await frame.locator('.preview').hover({ position: { x: 12, y: 12 } });
  await workbench.screenshot({ path: join(run, 'outline.png') });

  await tab(basename(files[1])).click();
  await outline.getByText(/No bookmarks in .*Review B\.pdf/).waitFor();
  assert.equal(await detail.count(), 0);
  await tab(basename(files[0])).click();
  await section.click();
  await frame.locator('.preview[data-current-page="1"]').waitFor();
  await header.click();
  console.log('Native PDF Outline follows tabs, preserves nested bookmarks, and opens direct and named destinations');
}

async function verifyPdfOrder(workbench, paths) {
  const expected = paths.map(path => basename(path));
  const tabs = workbench.locator('.editor-group-container.active .tab[data-resource-name]');
  const editors = workbench.locator('.part.sidebar .pane-header')
    .filter({ has: workbench.getByRole('heading', { name: 'Open Editors', exact: true }) })
    .locator('..').getByRole('listitem');
  await poll(async () => {
    const [tabNames, listedNames] = await Promise.all([
      tabs.evaluateAll(items => items.map(item => item.getAttribute('data-resource-name'))),
      editors.evaluateAll((rows, names) => rows.flatMap(row => {
        const name = names.find(name => row.getAttribute('aria-label')?.includes(name));
        return name ? [name] : [];
      }), expected),
    ]);
    return [tabNames, listedNames].every(names => JSON.stringify(names) === JSON.stringify(expected));
  }, `PDF tab and Open Editors order is ${expected.join(', ')}`);
}

async function verifyNavigatorSections(workbench) {
  const navigator = workbench.locator('.part.sidebar .explorer-viewlet .monaco-pane-view');
  const headers = navigator.locator('.split-view-view > .pane > .pane-header');
  const headerFor = name => headers.filter({ has: workbench.getByRole('heading', { name, exact: true }) });
  const names = ['Open Editors', 'Pinned Folders', 'Outline', 'Timeline'];
  for (const name of names) await navigator.getByRole('heading', { name, exact: true }).waitFor();
  assert.deepEqual(await headers.locator('h3').allTextContents(), names);

  const headerStyles = await headers.evaluateAll(nodes => nodes.map(node => {
    const style = getComputedStyle(node);
    return [style.height, style.backgroundColor, style.color, style.fontWeight, style.cursor, style.alignItems];
  }));
  for (const style of headerStyles) assert.deepEqual(style, headerStyles[0]);

  const dividers = navigator.locator(':scope > .monaco-split-view2 > .sash-container > .monaco-sash.horizontal');
  async function checkDivider(index) {
    await navigator.and(workbench.locator('.animated')).waitFor({ state: 'hidden' });
    const below = headers.nth(index + 1);
    const target = `${names[index]} / ${names[index + 1]}`;
    const original = (await below.boundingBox()).y;
    const positions = await dividers.evaluateAll(nodes => nodes.map(node => {
      const { y, height } = node.getBoundingClientRect();
      return y + height / 2;
    }));
    const dividerIndex = positions.findIndex(y => Math.abs(y - original) <= 2);
    assert.ok(dividerIndex >= 0, `${target} has a native divider at the section edge`);
    const divider = dividers.nth(dividerIndex);
    const isEnabled = () => divider.evaluate(element => !element.classList.contains('disabled'));
    await poll(isEnabled, `${target} has an enabled native divider`, 5_000);
    const { x, y, width, height } = await divider.boundingBox();
    const center = { x: x + width / 2, y: y + height / 2 };
    const distance = await divider.evaluate(element => element.classList.contains('maximum') ? -24 : 24);
    const highlighted = state => divider.evaluate((element, state) => {
      if (!element.classList.contains(state)) return false;
      const sample = document.createElement('span');
      sample.style.color = 'var(--vscode-sash-hoverBorder)';
      element.append(sample);
      const themeColor = getComputedStyle(sample).color;
      sample.remove();
      return getComputedStyle(element, '::before').backgroundColor === themeColor;
    }, state);

    await workbench.mouse.move(center.x, center.y);
    await poll(() => highlighted('hover'), `${target} uses the theme hover highlight`);
    await workbench.mouse.down();
    try {
      await poll(() => highlighted('active'), `${target} uses the theme drag highlight`);
      await workbench.mouse.move(center.x, center.y + distance, { steps: 4 });
    } finally {
      await workbench.mouse.up();
    }
    const moved = (await below.boundingBox()).y - original;
    assert.ok(moved * Math.sign(distance) > 4, `${target} resizes the sections when dragged`);
    const position = await divider.boundingBox();
    await workbench.mouse.move(center.x, position.y + position.height / 2);
    await workbench.mouse.down();
    await workbench.mouse.move(center.x, center.y, { steps: 4 });
    await workbench.mouse.up();
    await poll(async () => Math.abs((await below.boundingBox()).y - original) <= 1, `${target} resizes back`);
  }

  await checkDivider(0);
  const initiallyCollapsed = await navigator.locator('.pane-header[aria-expanded="false"] h3').allTextContents();
  for (const name of initiallyCollapsed) {
    const header = headerFor(name);
    await header.click();
    assert.equal(await header.getAttribute('aria-expanded'), 'true');
  }
  for (let index = 1; index < names.length - 1; index++) await checkDivider(index);
  for (const name of names) {
    const header = headerFor(name);
    await header.press('Enter');
    assert.equal(await header.getAttribute('aria-expanded'), 'false');
    if (!initiallyCollapsed.includes(name)) {
      await header.click();
      assert.equal(await header.getAttribute('aria-expanded'), 'true');
    }
  }
  console.log('Explorer sections share native headers, hover and drag highlights, and collapse controls');
}

async function verifyNavigator(workbench) {
  const sidebar = workbench.locator('.part.sidebar');
  const heading = label => sidebar.locator('.pane-header').filter({ has: workbench.getByRole('heading', { name: label, exact: true }) });
  await heading('Open Editors').waitFor();
  await heading('Pinned Folders').waitFor();
  const headers = await sidebar.locator('.pane-header h3:visible').allTextContents();
  assert.deepEqual(headers.slice(0, 2), ['Open Editors', 'Pinned Folders']);
  assert.ok(headers.indexOf('Outline') > 1 && headers.indexOf('Timeline') > 1);
  const editors = heading('Open Editors').locator('..');
  for (const file of files) await editors.getByRole('listitem', { name: new RegExp(basename(file)) }).waitFor();

  const activeFrame = await pdfFrame(workbench, basename(files[0]));
  await activeFrame.locator('[data-pdf-page="1"]').click();
  await workbench.keyboard.press('Control+b');
  await sidebar.waitFor({ state: 'hidden' });
  // Send the Russian layout's key value, but keep the same physical KeyB as Ctrl+B.
  const session = await workbench.context().newCDPSession(workbench);
  try {
    await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', modifiers: 2, code: 'KeyB', key: 'и', windowsVirtualKeyCode: 0 });
    await session.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, code: 'KeyB', key: 'и', windowsVirtualKeyCode: 0 });
    await sidebar.waitFor();
  } finally {
    await session.detach();
  }

  const otherSections = ['Open Editors', 'Outline', 'Timeline'].map(heading);
  const expandedSections = [];
  for (const section of otherSections) {
    if (await section.getAttribute('aria-expanded') === 'true') {
      expandedSections.push(section);
      await section.click();
    }
  }
  const nested = join(pinnedFolder, 'Reference');
  await mkdir(nested);
  await mkdir(archiveFolder);
  await copyFile(files[1], join(nested, 'Nested.PDF'));
  await copyFile(files[1], join(nested, 'Older.pdf'));
  await copyFile(files[1], join(nested, 'Between.pdf'));
  await copyFile(files[1], join(archiveFolder, 'Archive A.pdf'));
  await copyFile(files[1], join(archiveFolder, 'Archive Z.pdf'));
  await writeFile(join(nested, 'Notes.txt'), 'Excluded from the PDF navigator');
  const older = new Date(2025, 5, 1, 10, 5, 45);
  const middle = new Date(2025, 5, 2, 10, 5, 45);
  const newer = new Date(2025, 5, 3, 10, 5, 45);
  for (const path of [archiveFolder, files[0], join(nested, 'Older.pdf'), join(archiveFolder, 'Archive Z.pdf')]) {
    await utimes(path, older, older);
  }
  await utimes(join(nested, 'Between.pdf'), middle, middle);
  for (const path of [pinnedFolder, files[1], join(nested, 'Nested.PDF'), join(archiveFolder, 'Archive A.pdf')]) {
    await utimes(path, newer, newer);
  }

  const header = heading('Pinned Folders');
  const pinned = header.locator('..');
  await header.hover();
  const optionsButton = header.getByRole('button', { name: 'Pinned Folders Options' });
  const pin = header.getByRole('button', { name: 'Pin Folder…' });
  const refresh = header.getByRole('button', { name: 'Refresh Pinned Folders' });
  const positions = await Promise.all([optionsButton, pin, refresh].map(button => button.boundingBox()));
  assert.ok(positions.every(Boolean) && positions[0].x < positions[1].x && positions[1].x < positions[2].x);
  await pin.click();
  const row = name => pinned.getByRole('treeitem').filter({ has: workbench.getByText(name, { exact: true }) });
  const namesAtLevel = level => pinned.locator(`[role="treeitem"][aria-level="${level}"] .label-name`).allTextContents();
  const checkOrder = async (level, names, label) => {
    await poll(async () => JSON.stringify(await namesAtLevel(level)) === JSON.stringify(names), label);
  };
  const documents = row(basename(pinnedFolder));
  const archive = row(basename(archiveFolder));
  // Search before expanding either root. Only the matching path should be revealed.
  await pinned.getByRole('tree').focus();
  await workbench.keyboard.press('Control+Alt+f');
  const picker = workbench.locator('.quick-input-widget:visible');
  await picker.locator('input').fill('Nested.PDF');
  await picker.getByText('Nested.PDF', { exact: true }).first().click();
  const foundTab = workbench.locator('.editor-group-container .tab').filter({ hasText: 'Nested.PDF' }).first();
  await foundTab.waitFor();
  assert.equal(await archive.getAttribute('aria-expanded'), 'false');
  await foundTab.locator('.tab-actions .action-label').click();
  if (await row('Reference').getAttribute('aria-expanded') === 'true') await row('Reference').locator('.monaco-tl-twistie').click();
  if (await documents.getAttribute('aria-expanded') === 'true') await documents.locator('.monaco-tl-twistie').click();

  const reference = row('Reference');
  const date = '.pdfutl-pinned-date';
  const selectOption = async (option, activeSort) => {
    const menu = await openPinnedOptions(workbench, header);
    await menu.locator('[aria-checked="true"]').filter({ hasText: activeSort }).waitFor();
    const action = menu.getByText(option, { exact: true });
    await action.waitFor();
    // Code-OSS activates mouse menu actions after the menu has opened.
    await workbench.waitForTimeout(120);
    await action.click();
    await menu.waitFor({ state: 'hidden' });
  };
  await checkOrder(1, ['Archive', 'documents'], 'Pinned roots sort by name');
  await archive.locator('.monaco-tl-twistie').click();
  await documents.locator('.monaco-tl-twistie').click();
  await reference.locator('.monaco-tl-twistie').click();
  await checkOrder(3, ['Between.pdf', 'Nested.PDF', 'Older.pdf'], 'Name order starts in expanded descendants');
  await selectOption('Sort by name · Z–A', 'Sort by name · A–Z');
  await checkOrder(1, ['documents', 'Archive'], 'Pinned roots reverse name order');
  await checkOrder(2, ['Reference', 'Review B.pdf', 'Review A.pdf', 'Archive Z.pdf', 'Archive A.pdf'], 'Both roots reverse by name without refreshing');
  await checkOrder(3, ['Older.pdf', 'Nested.PDF', 'Between.pdf'], 'Expanded descendants reverse by name');
  await selectOption('Sort by date · Oldest first', 'Sort by name · Z–A');
  await checkOrder(1, ['Archive', 'documents'], 'Pinned roots sort oldest first');
  await checkOrder(2, ['Archive Z.pdf', 'Archive A.pdf', 'Reference', 'Review A.pdf', 'Review B.pdf'], 'Both roots sort oldest first');
  await checkOrder(3, ['Older.pdf', 'Between.pdf', 'Nested.PDF'], 'Expanded descendants sort chronologically');
  await selectOption('Hide modification dates', 'Sort by date · Oldest first');
  await pinned.locator(`${date}:visible`).first().waitFor({ state: 'hidden' });
  await selectOption('Sort by date · Newest first', 'Sort by date · Oldest first');
  await checkOrder(1, ['documents', 'Archive'], 'Pinned roots sort newest first');
  await checkOrder(2, ['Reference', 'Review B.pdf', 'Review A.pdf', 'Archive A.pdf', 'Archive Z.pdf'], 'Date sort applies with timestamps hidden');
  await checkOrder(3, ['Nested.PDF', 'Between.pdf', 'Older.pdf'], 'Nested PDFs reverse by date with timestamps hidden');
  await selectOption('Show modification dates', 'Sort by date · Newest first');
  await row('Nested.PDF').locator(`${date}:visible`).waitFor();
  await documents.hover();
  assert.equal(await documents.locator('.pdfutl-pinned-row .actions .action-item').count(), 1);
  await documents.getByRole('button', { name: 'Unpin Folder' }).and(documents.locator('.codicon-close')).waitFor();
  await reference.hover();
  assert.equal(await reference.locator('.pdfutl-pinned-row .actions .action-item').count(), 0);
  const dates = pinned.locator(`${date}:visible`);
  const edges = await dates.evaluateAll(elements => elements.map(element => element.getBoundingClientRect().right));
  assert.ok(edges.length >= 6 && Math.max(...edges) - Math.min(...edges) <= 1, 'Dates align at the right edge across levels');
  assert.equal(await archive.locator(date).textContent(), '25.06.01 10:05:45');
  const wide = (await sidebar.boundingBox()).width;
  await moveSidebarDivider(workbench, Math.round(172 - wide));
  await documents.hover();
  const narrowDate = await documents.locator(date).evaluate(element => {
    const row = element.closest('.monaco-list-row').getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(element.firstElementChild);
    return { row: row.toJSON(), lines: Array.from(text.getClientRects(), rect => rect.toJSON()) };
  });
  assert.ok(narrowDate.lines.length > 0 && narrowDate.lines.every(rect =>
    rect.left >= narrowDate.row.left && rect.right <= narrowDate.row.right &&
    rect.top >= narrowDate.row.top - 2 && rect.bottom <= narrowDate.row.bottom + 2),
  `Timestamp stays visible beside hover actions in a narrow sidebar: ${JSON.stringify(narrowDate)}`);
  await moveSidebarDivider(workbench, Math.round(wide - (await sidebar.boundingBox()).width));
  await copyFile(files[1], join(nested, 'Fresh nested.pdf'));
  await copyFile(files[1], join(archiveFolder, 'Fresh archive.pdf'));
  const newest = new Date(2025, 5, 4, 10, 5, 45);
  for (const path of [join(nested, 'Fresh nested.pdf'), join(archiveFolder, 'Fresh archive.pdf')]) {
    await utimes(path, newest, newest);
  }
  await utimes(archiveFolder, older, older);
  await row('Fresh nested.pdf').waitFor({ state: 'hidden' });
  await row('Fresh archive.pdf').waitFor({ state: 'hidden' });
  await header.hover();
  await refresh.click();
  await checkOrder(2, ['Reference', 'Review B.pdf', 'Review A.pdf', 'Fresh archive.pdf', 'Archive A.pdf', 'Archive Z.pdf'], 'Section refresh reloads the second pinned folder');
  await checkOrder(3, ['Fresh nested.pdf', 'Nested.PDF', 'Between.pdf', 'Older.pdf'], 'Section refresh reloads the expanded nested folder');
  await archive.hover();
  await archive.getByRole('button', { name: 'Unpin Folder' }).click();
  await archive.waitFor({ state: 'hidden' });
  assert.ok((await stat(archiveFolder)).isDirectory());
  await row('Nested.PDF').click();
  await waitForImage((await pdfFrame(workbench, 'Nested.PDF')).locator('[data-pdf-page="1"]'));
  assert.equal(await pinned.getByText('Notes.txt', { exact: true }).count(), 0);
  const nestedTab = workbench.locator('.editor-group-container .tab').filter({ hasText: 'Nested.PDF' });
  await nestedTab.locator('.tab-actions .action-label').click();
  await nestedTab.waitFor({ state: 'hidden' });
  for (const section of expandedSections) await section.click();
  await editors.getByRole('listitem', { name: /Review A\.pdf/ }).click();
  await workbench.locator('.editor-group-container.active .tab.active').filter({ hasText: basename(files[0]) }).waitFor();
  await workbench.mouse.move(350, 10);
  await workbench.screenshot({ path: join(run, 'navigator.png') });
  console.log('Pinned Folders options update both roots and expanded descendants, with one refresh and one unpin action');
}

async function openPinnedOptions(workbench, header) {
  await header.hover();
  await header.getByRole('button', { name: 'Pinned Folders Options' }).click();
  const menu = workbench.getByRole('menu').filter({ has: workbench.getByText(/^Sort by name/) });
  await menu.waitFor();
  return menu;
}

async function unpinRestoredFolder(workbench) {
  const folder = workbench.locator('.part.sidebar').getByRole('treeitem')
    .filter({ has: workbench.getByText(basename(pinnedFolder), { exact: true }) });
  await folder.waitFor();
  await folder.locator('.pdfutl-pinned-date').waitFor();
  const header = workbench.locator('.part.sidebar .pane-header').filter({
    has: workbench.getByRole('heading', { name: 'Pinned Folders', exact: true }),
  });
  const menu = await openPinnedOptions(workbench, header);
  await menu.locator('[aria-checked="true"]').filter({ hasText: 'Sort by date · Newest first' }).waitFor();
  await workbench.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await folder.hover();
  await folder.getByRole('button', { name: 'Unpin Folder' }).click();
  await folder.waitFor({ state: 'hidden' });
  assert.ok((await stat(pinnedFolder)).isDirectory());
  console.log('Pinned folders survived restart and unpinning left the directory on disk');
}

async function tabLayout(workbench) {
  return workbench.locator('.part.editor').evaluate(editor => {
    const area = editor.getBoundingClientRect();
    return Array.from(editor.querySelectorAll('.editor-group-container:not(.empty)'), group => {
      const bounds = group.getBoundingClientRect();
      return {
        position: [bounds.x - area.x, bounds.y - area.y, bounds.width, bounds.height]
          .map((value, index) => Math.round(100 * value / (index % 2 ? area.height : area.width))),
        active: group.classList.contains('active'),
        tabs: Array.from(group.querySelectorAll('.tab[data-resource-name]'), tab => ({
          name: tab.getAttribute('data-resource-name'),
          active: tab.classList.contains('active'),
        })),
      };
    });
  });
}

async function setReadingPositions(workbench) {
  const layout = await tabLayout(workbench);
  const secondName = basename(files[1]);
  const backgroundGroup = layout.findIndex(group => group.tabs.some(tab => tab.name === secondName && !tab.active));
  assert.ok(backgroundGroup >= 0, 'A PDF tab should be hidden by another tab in its group');

  const visibleName = layout[backgroundGroup].tabs.find(tab => tab.active).name;
  await tabInGroup(workbench, backgroundGroup, secondName).click();
  const background = await setReadingPosition(workbench, backgroundGroup, secondName, 1, 275, 133, 187);
  await tabInGroup(workbench, backgroundGroup, visibleName).click();

  const visible = [];
  for (const [group, { tabs }] of layout.entries()) {
    const name = tabs.find(tab => tab.active).name;
    visible.push(await setReadingPosition(workbench, group, name, group === 2 ? 1 : 2,
      200 + 50 * group, 177 + 31 * group, 225 + 44 * group));
  }
  return { visible, background };
}

function tabInGroup(workbench, group, name) {
  return workbench.locator('.editor-group-container:not(.empty)').nth(group)
    .locator('.tab[data-resource-name]').filter({ hasText: name });
}

async function setReadingPosition(workbench, group, name, page, zoom, scrollX, scrollY) {
  await tabInGroup(workbench, group, name).click();
  const frame = await pdfFrame(workbench, name, group);
  await closeSearch(frame);
  await closePageComments(frame);
  await verifyPdfToolLayout(frame);
  const zoomField = pdfZoomControls(workbench).getByRole('textbox', { name: 'Zoom percent' });
  await zoomField.fill(String(zoom));
  await zoomField.press('Enter');

  if (name !== basename(files[1])) {
    const popup = await findInPdf(frame, page === 2 ? 'Third LEDGER detail' : 'LEDGER annual review');
    await popup.getByText('1 of 1', { exact: true }).waitFor();
    await poll(async () => (await readingPosition(frame))?.page === page, `Search jumps to page ${page}`);
  }
  await closeSearch(frame);

  await poll(async () => (await readingPosition(frame))?.page === page, `Navigate to page ${page} in group ${group + 1}`);
  const before = await readingPosition(frame);
  await frame.locator('.stage').hover();
  await workbench.mouse.wheel(scrollX, scrollY);
  await poll(async () => {
    const after = await readingPosition(frame);
    return after?.page === page && after.x < before.x - 2 && after.y < before.y - 2;
  }, `Horizontal and vertical scroll on page ${page} in group ${group + 1}`);
  return { group, name, ...await readingPosition(frame) };
}

function readingPosition(frame) {
  return frame.evaluate(() => {
    const preview = document.querySelector('.preview');
    const page = Number(preview?.dataset.currentPage ?? 1);
    const view = document.querySelector('.stage');
    const paper = view?.querySelector(`[data-pdf-page="${page}"]`);
    if (!paper) return null;
    const bounds = paper.getBoundingClientRect();
    const stage = view.getBoundingClientRect();
    return { page, zoom: `${preview.dataset.zoomPercent}%`, x: bounds.x - stage.x, y: bounds.y - stage.y };
  });
}

async function verifyReadingPositions(workbench, { visible, background }) {
  for (const saved of visible) await verifyReadingPosition(workbench, saved);
  await tabInGroup(workbench, background.group, background.name).click();
  await verifyReadingPosition(workbench, background);
  console.log('Restored independent pages, zoom and both scroll axes in split and background PDF tabs');
}

async function verifyReadingPosition(workbench, saved) {
  const frame = await pdfFrame(workbench, saved.name, saved.group);
  let actual;
  await poll(async () => {
    actual = await readingPosition(frame);
    return actual?.page === saved.page && actual.zoom === saved.zoom &&
      Math.abs(actual.x - saved.x) <= 2 && Math.abs(actual.y - saved.y) <= 2;
  }, `${saved.name} in group ${saved.group + 1} restores page ${saved.page} at ${saved.zoom}`)
    .catch(error => { throw new Error(`${error.message}. Expected ${JSON.stringify(saved)}, got ${JSON.stringify(actual)}`); });
}

async function openLegacyWorkspace() {
  const legacy = join(run, 'Legacy Project.code-workspace');
  await writeFile(legacy, JSON.stringify({ folders: [{ path: dirname(files[0]) }] }));
  const secondaryArgs = portableArg ? ['--new-window', legacy] : workbenchArgs([legacy]);
  const secondary = spawn(executable, secondaryArgs, { env: launchEnv, stdio: 'ignore' });
  const exited = new Promise((resolve, reject) => {
    secondary.on('error', reject);
    secondary.on('exit', code => code === 0 ? resolve() : reject(new Error(`Workspace launch exited with ${code}`)));
  });
  await Promise.all([exited, poll(async () => {
    const titles = await Promise.all(app.windows().map(window => window.title()));
    return titles.some(title => title.includes('Legacy Project'));
  }, 'Legacy saved workspace was open before restart')]);
}

async function reopenPdfInWorkbench(file) {
  const args = workbenchArgs([file]).filter(arg => arg !== '--new-window');
  const secondary = spawn(executable, [...args, '--reuse-window'], { env: launchEnv, stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    secondary.on('error', reject);
    secondary.on('exit', code => code === 0 ? resolve() : reject(new Error(`Reopening PDF exited with ${code}`)));
  });
}

async function seedUntitledWorkspace() {
  const untitled = join(profile, 'Workspaces', 'legacy-untitled');
  await mkdir(untitled, { recursive: true });
  await writeFile(join(untitled, 'workspace.json'), JSON.stringify({ folders: [{ path: dirname(files[0]) }] }));
}

async function verifyRestoredSession(workbench, layout) {
  await poll(async () => JSON.stringify(await tabLayout(workbench)) === JSON.stringify(layout),
    'Restored group positions, tab order and active tab');
  assert.equal(app.windows().length, 1, 'Neither saved nor untitled legacy workspace was restored');
  assert.doesNotMatch(await workbench.title(), /Workspace|Legacy Project/);
  const frame = await pdfFrame(workbench, basename(copyPath));
  await waitForImage(frame.locator('[data-pdf-page="1"]'));
  await assertDocumentLayout(workbench);
  await workbench.screenshot({ path: join(run, 'restored.png') });
  console.log('Restored PDF tabs and split layout without reopening saved or untitled workspaces');
}

async function assertDocumentLayout(workbench) {
  await workbench.locator('.part.sidebar').waitFor();
  assert.equal(await workbench.locator('.part.activitybar').isVisible(), false, 'No activity strip');
  assert.equal(await workbench.getByText(/Restricted Mode/).first().isVisible(), false, 'No project trust indicator for loose PDFs');
}

async function expectSavedPdf(frame) {
  await frame.getByText('Saved review-copy.pdf', { exact: true }).waitFor();
  assert.ok((await readFile(copyPath)).subarray(0, 5).equals(Buffer.from('%PDF-')));
}

async function checkReopenedCopy(frame) {
  const panel = await openPageComments(frame);
  await panel.getByText('Verified review comment', { exact: true }).waitFor();
  await panel.getByRole('button').filter({ hasText: 'Verified review comment' }).getByText(currentUser, { exact: true }).waitFor();
  console.log('Comment round-tripped through a PDF copy');
}

async function splitTab(tab, page, direction) {
  await tab.click({ button: 'right' });
  await page.getByRole('menuitem', { name: /Split & Move/ }).hover();
  const items = page.getByRole('menuitem', { name: new RegExp(`Split ${direction}`) });
  await items.last().waitFor();
  // Code-OSS ignores mouse-up on menu items for 100 ms after mounting them.
  await new Promise(resolve => setTimeout(resolve, 140));
  await items.last().click();
}

async function pdfFrame(page, name, group) {
  const groupBounds = group === undefined ? null :
    await page.locator('.editor-group-container:not(.empty)').nth(group).boundingBox();
  let active;
  await poll(async () => {
    active = undefined;
    for (const frame of page.frames().reverse()) {
      const viewer = frame.getByRole('main', { name, exact: true });
      if (!await viewer.isVisible()) continue;
      const host = await frame.parentFrame()?.frameElement().catch(() => null);
      if (host && !await host.isVisible()) continue;
      if (groupBounds) {
        const bounds = await viewer.boundingBox();
        if (!bounds || bounds.x < groupBounds.x - 2 || bounds.x >= groupBounds.x + groupBounds.width ||
            bounds.y < groupBounds.y - 2 || bounds.y >= groupBounds.y + groupBounds.height) continue;
      }
      active = frame;
      return true;
    }
    return false;
  }, 'Active PDF webview');
  return active;
}



async function pressSearchEscape(popup, control) {
  await control.focus();
  const native = await app.browserWindow(popup);
  await native.evaluate(window => {
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  });
  await poll(() => popup.isClosed(), 'One Escape closes the entire search window');
}

async function closeSearch(frame) {
  const popup = await findSearchWindow(frame);
  if (!popup) return;
  await popup.getByRole('button', { name: 'Close search' }).click();
  await poll(() => popup.isClosed(), 'The standalone search window closes');
}

async function openPdfTools(frame) {
  await frame.locator('.preview').focus();
  await frame.page().keyboard.press('Control+f');
  return awaitSearchWindow(frame);
}

async function openPageComments(frame) {
  const panel = frame.getByRole('region', { name: 'Comments on current page' });
  if (!await panel.isVisible()) {
    await frame.locator('.preview').focus();
    await frame.page().keyboard.press('Control+Shift+m');
    await panel.waitFor();
  }
  return panel;
}

async function closePageComments(frame) {
  const close = frame.getByRole('button', { name: 'Close page comments' });
  if (await close.isVisible()) await close.click();
}

async function findInPdf(frame, text) {
  const popup = await openPdfTools(frame);
  const field = popup.getByRole('searchbox', { name: 'Find text' });
  if (await field.inputValue() === text) await field.fill('');
  await field.fill(text);
  await field.press('Enter');
  return popup;
}

async function verifySinglePageSearch(frame) {
  assert.equal(await pdfPageControls(frame).isVisible(), false, 'Single-page PDFs have no status-bar counter');
  const popup = await findInPdf(frame, 'LEDGER');
  await popup.getByText('1 of 1', { exact: true }).waitFor();
  const matches = popup.getByRole('list', { name: 'All matches' });
  await matches.getByRole('button').waitFor();
  assert.equal(await matches.getByText('Page 1', { exact: true }).count(), 0);
  await closeSearch(frame);
}

async function verifyIndependentZoom(workbench, frame) {
  const measureWorkbench = () => workbench.evaluate(() => devicePixelRatio);
  const field = pdfZoomControls(workbench).getByRole('textbox', { name: 'Zoom percent' });
  const measureWidth = () => frame.evaluate(() => {
    const page = document.querySelector('.page-paper').getBoundingClientRect();
    return page.width * devicePixelRatio;
  });
  const measurePdf = async () => ({ width: await measureWidth(), zoom: await field.inputValue() });
  const wheel = async (target, delta) => {
    await target.hover();
    await workbench.keyboard.down('Control');
    try {
      await workbench.mouse.wheel(0, delta);
    } finally {
      await workbench.keyboard.up('Control');
    }
  };
  await field.fill('100');
  await field.press('Enter');
  await poll(async () => (await measurePdf()).zoom === '100%', 'Set a fixed PDF zoom');
  const before = await measurePdf();
  const baseScale = await measureWorkbench();
  const header = workbench.getByRole('heading', { name: 'Pinned Folders', exact: true });
  await wheel(header, -120);
  await poll(async () => await measureWorkbench() > baseScale, 'Ctrl+wheel over the navigator enlarges the interface');
  const enlargedScale = await measureWorkbench();
  await poll(async () => {
    const after = await measurePdf();
    return after.zoom === before.zoom && Math.abs(after.width - before.width) < 2;
  }, 'Interface zoom preserves both the PDF zoom and the apparent size of the page');
  await wheel(frame.locator('.stage'), -120);
  await poll(async () => (await measurePdf()).width > before.width + 5, 'Ctrl+wheel over the preview zooms the PDF');
  assert.equal(await measureWorkbench(), enlargedScale);
  await wheel(header, 120);
  await poll(async () => await measureWorkbench() === baseScale, 'Ctrl+wheel zooms the interface back out');
  await pdfZoomControls(workbench).getByRole('button', { name: 'Fit page' }).click();
  await closeSearch(frame);
  console.log('Ctrl+wheel scales the workbench and the PDF preview independently');
}

async function verifyPageIndicatorPosition(frame) {
  const indicator = pdfPageControls(frame);
  await indicator.waitFor();
  assert.equal(await frame.locator('.page-indicator').count(), 0);
  const [counter, zoom] = await Promise.all([indicator.boundingBox(), pdfZoomControls(frame.page()).boundingBox()]);
  assert.ok(counter && zoom && counter.x + counter.width <= zoom.x && Math.abs(counter.y - zoom.y) <= 1);
}

function pdfPageControls(frame) {
  return frame.page().locator('.part.statusbar .pdfutl-status-page');
}

async function jumpToPage(frame, target) {
  await frame.locator('.preview').focus();
  const indicator = pdfPageControls(frame);
  await indicator.getByRole('button', { name: /Go to page$/ }).click();
  const field = indicator.getByRole('textbox', { name: 'Page number' });
  await field.fill(String(target));
  await field.press('Enter');
  await indicator.getByRole('button', { name: `Page ${target} of 2. Go to page` }).waitFor();
  await frame.locator(`.preview[data-current-page="${target}"]`).waitFor();
}

async function verifyPageIndicator(frame) {
  await verifyPageIndicatorPosition(frame);
  const indicator = pdfPageControls(frame);
  const stage = frame.locator('.stage');
  const originalBounds = await stage.boundingBox();
  await jumpToPage(frame, 2);
  await poll(() => frame.locator('[data-pdf-page="2"]').evaluate(node => {
    const page = node.getBoundingClientRect();
    const viewport = node.closest('.stage').getBoundingClientRect();
    return page.top >= viewport.top && page.top < viewport.bottom;
  }), 'The requested page is visible in the PDF preview');
  const pageTwoPosition = await readingPosition(frame);
  assert.ok(pageTwoPosition);
  async function assertPageUnchanged() {
    const actual = await readingPosition(frame);
    // The renderer may snap a settled page to the pixel grid after navigation.
    assert.ok(actual && actual.page === pageTwoPosition.page && actual.zoom === pageTwoPosition.zoom &&
      Math.abs(actual.x - pageTwoPosition.x) <= 1 && Math.abs(actual.y - pageTwoPosition.y) <= 1,
      'Invalid or cancelled input preserves the PDF position and zoom');
  }
  await indicator.getByRole('button', { name: /Go to page$/ }).click();
  const field = indicator.getByRole('textbox', { name: 'Page number' });
  assert.ok(await field.evaluate(node => document.activeElement === node && node.selectionStart === 0 && node.selectionEnd === node.value.length));
  assert.deepEqual(await stage.boundingBox(), originalBounds, 'Editing the page number preserves the PDF viewport');
  for (const invalid of ['0', '3', '1.5']) {
    await field.fill(invalid);
    await field.press('Enter');
    await frame.page().locator('.pdfutl-status-page-error[role="alert"]').waitFor();
    assert.equal(await field.getAttribute('aria-invalid'), 'true');
    await assertPageUnchanged();
  }
  await field.press('Escape');
  await indicator.getByRole('button', { name: 'Page 2 of 2. Go to page' }).waitFor();
  await assertPageUnchanged();
  await jumpToPage(frame, 1);
  assert.equal((await readingPosition(frame)).zoom, pageTwoPosition.zoom);
  await verifyPageIndicatorPosition(frame);
  console.log('Status-bar page counter jumps on Enter, validates the page number and cancels with Escape');
}

async function verifyToolOverlap(workbench) {
  await workbench.locator('.tab').filter({ hasText: basename(files[0]) }).first().click();
  const frame = await pdfFrame(workbench, basename(files[0]));
  const paper = frame.locator('[data-pdf-page="1"]');
  await waitForImage(paper);
  const owner = await app.browserWindow(workbench);
  const [origin, zoom] = await owner.evaluate(win => [win.getContentBounds(), win.webContents.getZoomFactor()]);
  async function screenBox(locator) {
    const b = await locator.boundingBox();
    assert.ok(b);
    return { x: origin.x + b.x * zoom, y: origin.y + b.y * zoom, width: b.width * zoom, height: b.height * zoom };
  }
  const intersects = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  const bounds = tool => tool.evaluate(win => win.getBounds());
  async function cover(tool, target) {
    const box = await screenBox(target);
    await tool.evaluate((win, b) => win.setBounds(b), {
      x: Math.round(box.x - 15), y: Math.round(box.y + box.height / 2), width: 300, height: 200,
    });
    const position = await bounds(tool);
    assert.ok(intersects(box, position), 'Test window covers the target');
    return position;
  }

  const popup = await findInPdf(frame, 'LEDGER');
  await popup.getByText('1 of 3', { exact: true }).waitFor();
  const search = await app.browserWindow(popup);
  const hit = paper.locator('.search-background > div > *').nth(1);
  const panel = await cover(search, hit);
  const before = await screenBox(hit);
  const results = popup.getByRole('list', { name: 'All matches' }).getByRole('button');
  await results.nth(1).click();
  await poll(async () => !intersects(await screenBox(hit), panel), 'The PDF scrolls out from behind Ctrl+F');
  const after = await screenBox(hit);
  assert.equal(after.x, before.x);
  assert.ok(Math.abs(after.y + after.height - panel.y) < 5, 'Minimal vertical motion');
  assert.deepEqual(await bounds(search), panel);
  await results.nth(1).press('Shift+Enter');
  await popup.getByText('1 of 3', { exact: true }).waitFor();
  await results.nth(0).press('Enter');
  await popup.getByText('2 of 3', { exact: true }).waitFor();
  assert.deepEqual(await screenBox(hit), after, 'Already visible results stay still in both directions');
  // At the document start there is nowhere above this panel to put the match.
  const rail = frame.locator('.pdf-scrollbar[data-axis="y"]');
  const railBox = await rail.boundingBox();
  const thumb = await rail.locator('[data-embedpdf-scrollbar-thumb]').boundingBox();
  assert.ok(railBox && thumb);
  const railX = thumb.x + thumb.width / 2;
  await workbench.mouse.move(railX, thumb.y + thumb.height / 2);
  await workbench.mouse.down();
  await workbench.mouse.move(railX, railBox.y + 1, { steps: 4 });
  await workbench.mouse.up();
  await poll(async () => Number(await rail.getAttribute('aria-valuenow')) <= 1,
    'The document is at its upper scroll limit');
  const firstHit = paper.locator('.search-background > div > *').first();
  const first = await screenBox(firstHit);
  const stage = await screenBox(frame.locator('.stage'));
  const blocked = { x: Math.round(first.x - 12), y: Math.round(stage.y), width: 300, height: 190 };
  await search.evaluate((win, b) => win.setBounds(b), blocked);
  await app.evaluate(({ screen }) => {
    globalThis.pdfutlCursor = screen.getCursorScreenPoint;
    screen.getCursorScreenPoint = () => ({ x: -10000, y: -10000 });
  });
  try {
    await popup.getByRole('searchbox').press('Shift+Enter');
    await popup.getByText('1 of 3', { exact: true }).waitFor();
    await poll(async () => !intersects(await bounds(search), await screenBox(firstHit)),
      'At the page edge the panel moves aside if scrolling cannot help');
    assert.deepEqual(await screenBox(firstHit), first, 'Fallback window move preserves the document');
    await search.evaluate((win, b) => win.setBounds(b), blocked);
    await poll(async () => intersects(await bounds(search), first), 'The search panel covers the match again');
    const pointerPanel = await bounds(search);
    await app.evaluate(({ screen }, b) => {
      screen.getCursorScreenPoint = () => ({ x: b.x + 10, y: b.y + 10 });
    }, pointerPanel);
    await results.nth(0).click();
    await popup.waitForTimeout(200);
    assert.deepEqual(await bounds(search), pointerPanel, 'The search panel never moves from under the pointer');
  } finally {
    await app.evaluate(({ screen }) => { screen.getCursorScreenPoint = globalThis.pdfutlCursor; });
  }
  await closeSearch(frame);

  await frame.locator('.preview').press('Control+Home');
  await addReviewComment(frame, paper, 96, 'Check window geometry');
  const card = await commentCard(frame);
  const dialog = await app.browserWindow(card.page());
  const opened = app.waitForEvent('window');
  await frame.locator('.preview').press('Control+Alt+m');
  const comments = await opened;
  const row = comments.getByRole('button', { name: /Check window geometry/ });
  await row.waitFor();
  const list = await app.browserWindow(comments);
  await verifyOwnedWindow(owner, list);
  const text = paper.locator('.active-comment-fragment polygon').first();
  const icon = paper.locator('.annotation-marker[aria-current="true"] svg');
  const panelBounds = await cover(list, text);
  await dialog.evaluate((win, b) => win.setBounds({ ...b, x: b.x + 120 }), panelBounds);
  await app.evaluate(({ screen }, b) => {
    screen.getCursorScreenPoint = () => ({ x: b.x + 10, y: b.y + 48 });
  }, panelBounds);
  try {
    await row.click({ position: { x: 10, y: 12 } });
    await poll(async () => {
      const cardBounds = await bounds(dialog);
      const selection = [await screenBox(text), await screenBox(icon)];
      return !intersects(cardBounds, panelBounds) &&
        selection.every(box => !intersects(box, cardBounds) && !intersects(box, panelBounds));
    }, 'The fragment, marker, comment dialog and list are separate');
  } finally {
    await app.evaluate(({ screen }) => { screen.getCursorScreenPoint = globalThis.pdfutlCursor; });
  }
  assert.deepEqual(await bounds(list), panelBounds);
  assert.ok(await row.evaluate(node => node === document.activeElement));
  console.log('Overlapping Ctrl+F and comments windows uncover the fragment with stable list position and focus');
}

async function verifySearchScroll(frame) {
  const workbench = frame.page();
  const preview = frame.locator('.preview');
  const zoom = pdfZoomControls(workbench).getByRole('textbox', { name: 'Zoom percent' });
  const initialZoom = await zoom.inputValue();
  await zoom.fill('249');
  await zoom.press('Enter');
  await frame.locator('.preview[data-zoom-percent="249"]').waitFor();

  const popup = await openPdfTools(frame);
  const field = popup.getByRole('searchbox', { name: 'Find text' });
  await field.fill('ledger');
  await popup.getByText('1 of 3', { exact: true }).waitFor();
  await popup.getByRole('list', { name: 'All matches' }).getByRole('button').nth(1).click();
  await popup.getByText('2 of 3', { exact: true }).waitFor();

  const owner = await app.browserWindow(workbench);
  await owner.evaluate(native => native.focus());
  const firstHit = frame.locator('[data-pdf-page="1"] .search-background > div > *').first();
  function matchInset() {
    return firstHit.evaluate(hit => {
      const bounds = hit.getBoundingClientRect();
      const stage = hit.closest('.stage').getBoundingClientRect();
      return { x: bounds.left - stage.left, y: bounds.top - stage.top };
    });
  }
  const vertical = frame.locator('.pdf-scrollbar[data-axis="y"]');
  const verticalTrack = await vertical.boundingBox();
  const verticalThumb = await vertical.locator('[data-embedpdf-scrollbar-thumb]').boundingBox();
  assert.ok(verticalTrack && verticalThumb && verticalThumb.height < verticalTrack.height);
  const currentY = Number(await vertical.getAttribute('aria-valuenow'));
  const maxY = Number(await vertical.getAttribute('aria-valuemax'));
  const desiredY = currentY + (await matchInset()).y - 64;
  const thumbY = verticalTrack.y + verticalThumb.height / 2 + desiredY / maxY * (verticalTrack.height - verticalThumb.height);
  const thumbX = verticalThumb.x + verticalThumb.width / 2;
  await workbench.mouse.move(thumbX, verticalThumb.y + verticalThumb.height / 2);
  await workbench.mouse.down();
  await workbench.mouse.move(thumbX, thumbY, { steps: 8 });
  await workbench.mouse.up();
  await poll(async () => Math.abs((await matchInset()).y - 64) < 14, 'The first match is vertically visible before the horizontal test');

  const scrollbar = frame.locator('.pdf-scrollbar[data-axis="x"]');
  const track = await scrollbar.boundingBox();
  const thumb = await scrollbar.locator('[data-embedpdf-scrollbar-thumb]').boundingBox();
  assert.ok(track && thumb && thumb.width < track.width);
  await workbench.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
  await workbench.mouse.down();
  await workbench.mouse.move(track.x + track.width - 2, thumb.y + thumb.height / 2, { steps: 8 });
  await workbench.mouse.up();

  await poll(async () => (await matchInset()).x < 0, 'Horizontal scrolling clips the first match');
  const before = await readingPosition(frame);
  await preview.focus();
  await workbench.keyboard.press('Control+f');
  await field.press('Shift+Enter');
  await popup.getByText('1 of 3', { exact: true }).waitFor();
  await poll(async () => (await matchInset()).x >= -0.5, 'Search reveals the horizontally clipped match');
  const visible = await readingPosition(frame);
  assert.equal(visible.y, before.y, 'Showing a match clipped horizontally leaves the vertical view in place');

  await field.press('Enter');
  await popup.getByText('2 of 3', { exact: true }).waitFor();
  assert.deepEqual(await readingPosition(frame), visible, 'Enter leaves a fully visible match in place at 249%');
  await field.press('Shift+Enter');
  await popup.getByText('1 of 3', { exact: true }).waitFor();
  assert.deepEqual(await readingPosition(frame), visible, 'Shift+Enter leaves a fully visible match in place at 249%');
  await closeSearch(frame);
  await zoom.fill(initialZoom);
  await zoom.press('Enter');
  console.log('Search keeps visible matches in place at 249% and scrolls the clipped axis only');
}

async function verifySearchPanel(frame, nativeTab) {
  const workbench = frame.page();
  const preview = frame.locator('.preview');
  const stage = frame.locator('.stage');
  assert.equal(await frame.getByRole('searchbox', { name: 'Find text' }).count(), 0);
  const background = await stage.evaluate(node => {
    const style = getComputedStyle(node);
    const tabColor = style.getPropertyValue('--vscode-tab-inactiveBackground').trim();
    const probe = document.createElement('span');
    probe.style.backgroundColor = tabColor || style.getPropertyValue('--vscode-editorGroupHeader-tabsBackground').trim() || '#2d2d2d';
    document.body.append(probe);
    const expected = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { actual: style.backgroundColor, expected, tabColor };
  });
  assert.ok(background.tabColor, 'Code-OSS supplies the inactive tab color');
  assert.equal(background.actual, background.expected, 'The preview background matches the inactive tab color');
  const cdp = await workbench.context().newCDPSession(workbench);
  async function pressRussian(code, key, modifiers) {
    const event = { modifiers, code, key, windowsVirtualKeyCode: 0 };
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  }
  try {
    for (const focus of [preview, nativeTab]) {
      await focus.focus();
      await pressRussian('KeyF', 'а', 2);
      const popup = await awaitSearchWindow(frame);
      const field = popup.getByRole('searchbox', { name: 'Find text' });
      await poll(async () => await field.evaluate(node => document.activeElement === node), 'The search window has keyboard focus');
      await closeSearch(frame);
      await focus.focus();
      await workbench.keyboard.press('Control+Shift+m');
      const comments = frame.getByRole('region', { name: 'Comments on current page' });
      await comments.waitFor();
      await focus.focus();
      await pressRussian('KeyM', 'Ь', 10);
      await comments.waitFor({ state: 'hidden' });
    }
  } finally {
    await cdp.detach();
  }
  console.log('Ctrl+F and Ctrl+Shift+M work in both keyboard layouts');
}

async function verifyPdfToolLayout(frame) {
  assert.equal(await frame.locator('.pdf-editor-toolbar, .page-indicator').count(), 0);
  await frame.page().locator('.part.statusbar').getByRole('button', { name: 'Choose editor mode' }).waitFor();
  const layout = await pdfZoomControls(frame.page()).evaluate(bar => {
    const controls = [...bar.querySelectorAll('button, input')];
    return {
      bounds: controls.map(node => node.getBoundingClientRect().toJSON()),
      labels: controls.map(node => node.getAttribute('aria-label')),
    };
  });
  assert.equal(layout.labels.join(', '), 'Zoom out, Zoom percent, Zoom in, Fit page');
  assert.ok(layout.bounds.every((rect, index) => !index || rect.left >= layout.bounds[index - 1].right));
}

function pdfZoomControls(workbench) {
  return workbench.locator('.part.statusbar').getByRole('group', { name: 'PDF zoom', exact: true });
}

async function verifyPdfScrollbars(workbench) {
  const tab = file => workbench.locator('.tab').filter({ hasText: basename(file) }).first();
  await tab(files[0]).click();
  const frame = await pdfFrame(workbench, basename(files[0]));
  await waitForImage(frame.locator('[data-pdf-page="1"]'));
  const vertical = frame.locator('[role="scrollbar"][aria-orientation="vertical"]');
  await vertical.waitFor();
  const thumb = await vertical.locator('[data-embedpdf-scrollbar-thumb]').boundingBox();
  const track = await vertical.boundingBox();
  assert.ok(thumb && track && thumb.height < track.height);
  const mouse = workbench.mouse;
  await mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
  await mouse.down();
  await mouse.move(thumb.x + thumb.width / 2, track.y + track.height - 2, { steps: 8 });
  await mouse.up();
  await poll(async () => Number(await vertical.getAttribute('aria-valuenow')) > 0, 'Dragging the PDF scrollbar scrolls the stage');

  await frame.locator('.preview').focus();
  await workbench.keyboard.press('Control+Shift+F11');
  await frame.locator('.viewer[data-clean-reading="true"]').waitFor();
  await vertical.waitFor({ state: 'hidden' });
  await workbench.keyboard.press('Control+Shift+F11');
  await vertical.waitFor();

  await tab(files[1]).click();
  const singlePage = await pdfFrame(workbench, basename(files[1]));
  await waitForImage(singlePage.locator('[data-pdf-page="1"]'));
  const zoom = pdfZoomControls(workbench);
  await zoom.getByRole('button', { name: 'Fit page' }).click();
  const scrollbars = singlePage.getByRole('scrollbar');
  await scrollbars.first().waitFor({ state: 'hidden' });
  const percent = zoom.getByRole('textbox', { name: 'Zoom percent' });
  await percent.fill('300');
  await percent.press('Enter');
  await singlePage.locator('[aria-orientation="horizontal"][role="scrollbar"]').waitFor();
  await singlePage.locator('[aria-orientation="vertical"][role="scrollbar"]').waitFor();
  console.log('The PDF scrollbar is draggable and each axis appears only when the page overflows');
}

async function selectEditorMode(workbench, label) {
  const mode = workbench.getByRole('button', { name: 'Choose editor mode' });
  await mode.click();
  const action = workbench.locator('.context-view .monaco-menu').getByText(label, { exact: typeof label === 'string' });
  await action.waitFor();
  // Code-OSS ignores mouse-up for the first 100 ms after mounting a menu.
  await workbench.waitForTimeout(120);
  await action.click();
}

async function verifyTextEditorWorker(workbench) {
  const tab = workbench.getByRole('tab').filter({ hasText: basename(files[0]) }).first();
  await tab.click();
  const frame = await pdfFrame(workbench, basename(files[0]));
  await waitForImage(frame.locator('[data-pdf-page="1"]'));

  let editorWorkerReady = false;
  const workerErrors = [];
  workbench.on('pageerror', error => {
    if (error.message.includes('editorWebWorkerMain.js')) workerErrors.push(error.message);
  });
  await workbench.exposeFunction('reportPdfutlEditorWorkerReady', () => { editorWorkerReady = true; });
  await workbench.evaluate(() => {
    globalThis.Worker = new Proxy(globalThis.Worker, {
      construct(target, args, newTarget) {
        const worker = Reflect.construct(target, args, newTarget);
        if (args[1]?.name === 'editorWorkerService') {
          worker.addEventListener('message', event => {
            if (event.data?.type === 'vscode-worker-ready') void globalThis.reportPdfutlEditorWorkerReady();
          });
        }
        return worker;
      },
    });
  });

  const text = workbench.locator('.editor-group-container.active .monaco-editor .view-lines');

  await selectEditorMode(workbench, 'Text Editor');
  await text.getByText(/%PDF-/).first().waitFor();
  await poll(() => {
    assert.deepEqual(workerErrors, []);
    return editorWorkerReady;
  }, 'The text editor Web Worker starts');
  await text.click();
  await workbench.keyboard.press('Control+End');
  await text.locator('.detected-link').filter({ hasText: workerLink }).waitFor();
  await workbench.keyboard.insertText('PDFUTL_WORKER_EDIT');
  await text.getByText('PDFUTL_WORKER_EDIT', { exact: true }).waitFor();
  await workbench.keyboard.press('Control+z');
  await text.getByText('PDFUTL_WORKER_EDIT', { exact: true }).waitFor({ state: 'hidden' });

  await selectEditorMode(workbench, /^PDF Viewer/);
  await waitForImage((await pdfFrame(workbench, basename(files[0]))).locator('[data-pdf-page="1"]'));
  await selectEditorMode(workbench, 'Text Editor');
  await text.waitFor();
  await selectEditorMode(workbench, /^PDF Viewer/);
  await waitForImage((await pdfFrame(workbench, basename(files[0]))).locator('[data-pdf-page="1"]'));
  assert.deepEqual(workerErrors, []);
  assert.deepEqual(await readFile(files[0]), originalBytes[0]);
  console.log('The text editor worker starts, detects links, and survives switching between editor modes');
}

async function verifyStatusZoom(workbench) {
  const name = basename(files[0]);
  const tab = workbench.locator('.tab').filter({ hasText: name }).first();
  await tab.click();
  const frame = await pdfFrame(workbench, name);
  await waitForImage(frame.locator('[data-pdf-page="1"]'));
  await verifyPdfToolLayout(frame);
  await verifyEditorToolbar(workbench, frame, files[0]);
  await verifyPageIndicator(frame);
  await chooseMenubarAction(workbench, 'Go', 'Go to Page...');
  const pageInput = pdfPageControls(frame).getByRole('textbox', { name: 'Page number' });
  await pageInput.waitFor();
  await pageInput.press('Escape');
  await frame.locator('.preview').focus();
  await workbench.keyboard.press('Control+g');
  await pageInput.waitFor();
  await pageInput.press('Escape');
  const zoom = pdfZoomControls(workbench);
  const value = zoom.getByRole('textbox', { name: 'Zoom percent' });
  const bell = workbench.locator('.part.statusbar [id="status.notifications"]');
  const bellPosition = await bell.boundingBox();
  const zoomPosition = await zoom.boundingBox();
  assert.ok(bellPosition && zoomPosition && zoomPosition.x + zoomPosition.width <= bellPosition.x);
  assert.equal(await bell.evaluate(item => [...item.parentElement.children].filter(entry => entry.getBoundingClientRect().width)
    .sort((left, right) => right.getBoundingClientRect().right - left.getBoundingClientRect().right)[0] === item), true);

  async function setZoom(percent) {
    await value.fill('');
    await value.fill(String(percent));
    await value.press('Enter');
    await poll(async () => await value.inputValue() === `${percent}%`, `Status bar applies ${percent}% zoom`);
  }
  await value.fill('5001');
  await value.press('Enter');
  await poll(async () => await value.getAttribute('aria-invalid') === 'true', 'Out-of-range zoom is explained');
  await value.press('Escape');
  assert.equal(await value.getAttribute('aria-invalid'), null);
  await setZoom(125);
  await zoom.getByRole('button', { name: 'Zoom out' }).click();
  await poll(async () => Number.parseInt(await value.inputValue(), 10) < 125, 'Status bar zooms out');
  await zoom.getByRole('button', { name: 'Zoom in' }).click();
  await poll(async () => Number.parseInt(await value.inputValue(), 10) >= 125, 'Status bar zooms in');
  await zoom.getByRole('button', { name: 'Fit page' }).click();
  await poll(async () => Number.parseInt(await value.inputValue(), 10) !== 125, 'Fit Page updates the status bar');
  await verifyIndependentZoom(workbench, frame);
  await setZoom(125);
  await splitTab(tab, workbench, 'Right');
  const rightTab = tabInGroup(workbench, 1, name);
  await rightTab.click();
  const right = await pdfFrame(workbench, name, 1);
  await waitForImage(right.locator('[data-pdf-page="1"]'));
  await setZoom(175);
  await jumpToPage(right, 2);
  const leftTab = tabInGroup(workbench, 0, name);
  await leftTab.click();
  await poll(async () => await value.inputValue() === '125%', 'Left PDF retains its own zoom');
  await pdfPageControls(frame).getByRole('button', { name: 'Page 1 of 2. Go to page' }).waitFor();
  await rightTab.click();
  await poll(async () => await value.inputValue() === '175%', 'Status bar follows the active split');
  await pdfPageControls(right).getByRole('button', { name: 'Page 2 of 2. Go to page' }).waitFor();
  await verifyFullscreen(await pdfFrame(workbench, name, 1), rightTab);

  await selectEditorMode(workbench, 'Text Editor');
  await zoom.waitFor({ state: 'hidden' });
  assert.equal(await pdfPageControls(right).isVisible(), false);
  await selectEditorMode(workbench, /^PDF Viewer/);
  await zoom.waitFor();
  console.log('Editor mode, page number and zoom follow the active PDF in the status bar');
}



async function findSearchWindow(frame) {
  for (const candidate of app.windows()) {
    if (candidate !== frame.page() && !candidate.isClosed() && await candidate.getByRole('searchbox', { name: 'Find text' }).count()) {
      return candidate;
    }
  }
}

async function awaitSearchWindow(frame) {
  let popup;
  await poll(async () => Boolean(popup = await findSearchWindow(frame)), 'The standalone search window is open');
  await popup.getByRole('searchbox', { name: 'Find text' }).waitFor();
  return popup;
}

async function verifyOwnedWindow(owner, tool) {
  const id = await owner.evaluate(native => native.id);
  await poll(() => tool.evaluate((native, id) => native.getParentWindow()?.id === id, id), 'Tool belongs to the active editor window');
  await poll(() => tool.evaluate(native => native.isVisible()), 'Tool is visible after painting');
  assert.deepEqual(await tool.evaluate(native => native.pdfutlFirstShow),
    { painted: true, background: '#242424', owned: true }, 'The first visible frame is painted, themed and attached');
  await owner.evaluate(native => native.minimize());
  await poll(() => owner.evaluate(native => native.isMinimized()), 'The main window finishes minimizing');
  await poll(() => tool.evaluate(native => !native.isVisible()), 'Minimizing the editor hides its tool');
  await owner.evaluate(native => native.restore());
  await poll(() => tool.evaluate(native => native.isVisible() && !native.isMinimized()), 'Restoring the editor restores its tool');
}

async function commentCard(frame) {
  if (viewerOnly) return frame.getByRole('region', { name: 'Comment card' });
  let card;
  await poll(async () => {
    for (const window of app.windows()) {
      if (window === frame.page() || window.isClosed()) continue;
      const candidate = window.getByRole('region', { name: 'Comment card' });
      if (await candidate.count().catch(() => 0)) { card = candidate; return true; }
    }
  }, 'The comment window opened');
  return card;
}

async function verifyAttachedComment(frame) {
  const polygon = frame.locator('.active-comment-fragment polygon').last();
  await polygon.waitFor({ state: 'attached' });
  assert.ok(await polygon.evaluate(shape => {
    const marker = document.querySelector('.annotation-marker[aria-current="true"] svg');
    if (!marker) return false;
    const path = marker.querySelector('path').getAttribute('d');
    const tip = /L([.\d-]+) 16/.exec(path);
    if (!tip) return false;
    const point = new DOMPoint(Number(tip[1]), 16).matrixTransform(marker.getScreenCTM());
    return [1, 2].some(i => {
      const end = shape.points[i].matrixTransform(shape.getScreenCTM());
      return Math.hypot(end.x - point.x, end.y - point.y) < 1;
    });
  }), 'The icon tip touches the trailing edge of the final highlighted line');
}

async function verifyThreadDialog(workbench) {
  const name = basename(files[0]);
  const tab = workbench.locator('.tab').filter({ hasText: name }).first();
  await tab.click();
  let frame = await pdfFrame(workbench, name);
  await addReviewComment(frame, frame.locator('[data-pdf-page="1"]'), 44, 'Thread root');
  let card = await commentCard(frame);
  const tool = await app.browserWindow(card.page());
  await verifyOwnedWindow(await app.browserWindow(workbench), tool);
  assert.equal(await card.locator('header').evaluate(el => getComputedStyle(el).webkitAppRegion), 'drag');
  const input = card.getByRole('textbox', { name: 'Reply text' });
  assert.equal(await input.locator('xpath=preceding-sibling::label').innerText(), currentUser);
  const readingBounds = await tool.evaluate(win => {
    win.setBounds({ width: 437, height: 313 });
    return win.getBounds();
  });
  for (let i = 0; i < 12; i++) {
    await workbench.mouse.move(8 + i, 16);
    await card.page().mouse.move(20 + i, i % 2 ? 10 : 55);
    await card.page().evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await tool.evaluate(win => win.getBounds()), readingBounds, 'Pointer movement leaves the reading window in place and at its chosen size');
  }
  await input.focus();
  await input.press('a');
  assert.deepEqual(await tool.evaluate(win => win.getBounds()), readingBounds, 'Focus and a single-line edit leave the window size unchanged');
  const oneLine = (await input.boundingBox()).height;
  const longReply = Array.from({ length: 68 }, (_, i) => 'Detail ' + (i + 1)).join('\n');
  await input.fill(longReply);
  await poll(async () => (await input.boundingBox()).height > oneLine * 4, 'Reply composer grows');
  await poll(() => card.page().evaluate(() => {
    const body = document.querySelector('.pdf-thread-body');
    return body.scrollHeight > body.clientHeight;
  }), 'Long conversation scrolls inside the window');
  const maxHeight = await app.evaluate(({ screen }, bounds) => Math.floor(screen.getDisplayMatching(bounds).workArea.height * 2 / 3), readingBounds);
  await poll(async () => (await tool.evaluate(win => win.getBounds().height)) > readingBounds.height, 'Adding lines grows the window vertically');
  const afterEdit = await tool.evaluate(win => win.getBounds());
  assert.equal(afterEdit.width, readingBounds.width, 'Autosizing a long reply only changes height');
  assert.ok(afterEdit.height <= maxHeight + 1, 'Height is limited to two thirds of the native work area');
  await input.press('Control+Enter');
  await card.getByText('Detail 68', { exact: false }).first().waitFor();
  await poll(async () => await input.inputValue() === '', 'Saved reply clears the composer');
  await input.fill('Second reply');
  await card.getByRole('button', { name: 'Reply', exact: true }).click();
  await card.getByText('Second reply', { exact: true }).waitFor();
  await input.fill('Unsent reply');
  const firstMessage = card.locator('.pdf-thread-message').first();
  const threadBody = card.locator('.pdf-thread-body');
  await threadBody.evaluate(body => { body.scrollTop = 0; });
  const top = await threadBody.evaluate(body => body.scrollTop);
  const firstEditor = firstMessage.getByRole('textbox', { name: 'Comment text' });
  await firstMessage.getByRole('button', { name: 'Edit comment' }).click();
  assert.equal(await firstEditor.inputValue(), 'Thread root');
  assert.ok(await firstEditor.evaluate(field => field === field.ownerDocument.activeElement));
  assert.equal(await firstMessage.locator('.pdf-thread-text').count(), 0);
  assert.equal(await threadBody.evaluate(body => body.scrollTop), top, 'Editing the first message keeps the top of a long thread visible');
  await firstEditor.fill('Revised thread root');
  await firstEditor.press('Control+Enter');
  await firstMessage.getByText('Revised thread root', { exact: true }).waitFor();
  assert.equal(await firstEditor.count(), 0);
  assert.equal(await threadBody.evaluate(body => body.scrollTop), top, 'Saving restores the text at the same position');
  assert.equal(await input.inputValue(), 'Unsent reply');
  const lastMessage = card.locator('.pdf-thread-message').last();
  const lastEditor = lastMessage.getByRole('textbox', { name: 'Comment text' });
  await lastMessage.getByRole('button', { name: 'Edit comment' }).click();
  await lastEditor.fill('Discard this edit');
  await lastMessage.getByRole('button', { name: 'Cancel editing' }).click();
  await lastMessage.getByText('Second reply', { exact: true }).waitFor();
  await lastMessage.getByRole('button', { name: 'Edit comment' }).click();
  await lastEditor.fill('Revised second reply');
  await lastMessage.getByRole('button', { name: 'Save comment' }).click();
  await lastMessage.getByText('Revised second reply', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), 'Unsent reply');
  console.log('Root and reply edit in place; save and cancel preserve the thread position and unsent reply.');
  await card.getByRole('button', { name: 'Resolve' }).click();
  await poll(() => card.page().isClosed(), 'Resolve closes the dialog');
  await frame.locator('.annotation-marker').waitFor({ state: 'hidden' });
  await frame.locator('.preview').press('Control+Alt+Shift+m');
  await frame.locator('.annotation-marker[data-resolved=true]').click();
  card = await commentCard(frame);
  await card.getByRole('button', { name: 'Reopen' }).click();
  await card.getByRole('button', { name: 'Resolve' }).waitFor();
  await card.getByRole('button', { name: 'Resolve' }).click();
  await poll(() => card.page().isClosed(), 'Resolved again');
  await tab.hover();
  await tab.locator('.tab-actions .action-label').click();
  await tab.waitFor({ state: 'hidden' });
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, files[0]);
  await workbench.bringToFront();
  await chooseMenubarAction(workbench, 'File', 'Open File...');
  await tab.waitFor();
  frame = await pdfFrame(workbench, name);
  await waitForImage(frame.locator('[data-pdf-page="1"]'));
  await frame.locator('.preview').press('Control+Alt+Shift+m');
  await frame.locator('.annotation-marker[data-resolved=true]').click();
  card = await commentCard(frame);
  await card.getByRole('button', { name: 'Reopen' }).waitFor();
  assert.deepEqual(await card.locator('.pdf-thread-text').allTextContents(), ['Revised thread root', longReply, 'Revised second reply']);
  assert.deepEqual(await readFile(files[0]), originalBytes[0]);
  await card.page().keyboard.down('Escape').catch(error => { if (!card.page().isClosed()) throw error; });
  await poll(() => card.page().isClosed(), 'Escape closes the thread');
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, copyPath);
  await chooseMenubarAction(workbench, 'File', 'Save PDF Copy with Annotations…');
  await expectSavedPdf(frame);
  await workbench.keyboard.press('Control+o');
  await workbench.getByRole('tab').filter({ hasText: basename(copyPath) }).first().waitFor();
  const copy = await pdfFrame(workbench, basename(copyPath));
  await waitForImage(copy.locator('[data-pdf-page="1"]'));
  await copy.locator('.preview').press('Control+Alt+Shift+m');
  await copy.locator('.annotation-marker[data-resolved=true]').click();
  card = await commentCard(copy);
  await card.getByRole('button', { name: 'Reopen' }).waitFor();
  assert.deepEqual(await card.locator('.pdf-thread-text').allTextContents(), ['Revised thread root', longReply, 'Revised second reply']);
  await workbench.getByRole('tab').filter({ hasText: basename(files[1]) }).first().click();
  const native = await pdfFrame(workbench, basename(files[1]));
  await waitForImage(native.locator('[data-pdf-page="1"]'));
  const marker = native.getByRole('button', { name: /Open comment.*Original sticky note/ });
  await marker.click();
  card = await commentCard(native);
  const reply = card.getByRole('textbox', { name: 'Reply text' });
  await reply.fill('Native reply');
  await reply.press('Control+Enter');
  await card.getByText('Native reply', { exact: true }).waitFor();
  await card.getByRole('button', { name: 'Resolve' }).click();
  await poll(() => card.page().isClosed(), 'Resolved the native note');
  await native.locator('.preview').press('Control+z');
  await marker.click();
  card = await commentCard(native);
  await card.getByRole('button', { name: 'Resolve' }).waitFor();
  await card.getByText('Native reply', { exact: true }).waitFor();
  console.log('Owned dialog, growing composer, overflow, replies, resolve, reopen, profile restore, PDF export and native-note undo passed.');
}

async function verifyDocumentComments(workbench) {
  const tab = file => workbench.locator('.tab').filter({ hasText: basename(file) }).first();
  await tab(files[0]).click();
  const frame = await pdfFrame(workbench, basename(files[0]));
  const preview = frame.locator('.preview');
  const owner = await app.browserWindow(workbench);
  await waitForImage(frame.locator('[data-pdf-page="1"]'));
  const opened = app.waitForEvent('window');
  await preview.focus();
  await workbench.keyboard.press('Control+Alt+m');
  const popup = await opened;
  const list = popup.getByRole('list', { name: 'Document comments' });
  await popup.getByText('No comments in this document.').waitFor();
  const tool = await app.browserWindow(popup);
  await verifyOwnedWindow(owner, tool);
  assert.deepEqual(await tool.evaluate(native => [native.isAlwaysOnTop(), native.isResizable(), native.isModal()]), [false, true, false]);
  await tool.evaluate(native => native.setBounds({ x: 10, y: 80, width: 340, height: 300 }));
  await owner.evaluate(native => native.focus());
  await addReviewComment(frame, frame.locator('[data-pdf-page="1"]'), 44, 'First page note');
  await list.getByRole('button', { name: /First page note/ }).waitFor();
  let card = await commentCard(frame);
  await tab(files[0]).click();
  await owner.evaluate(native => native.focus());
  await poll(() => owner.evaluate(native => native.isFocused()), 'Main window receives keyboard focus');
  await preview.press('F11');
  await frame.locator('.preview[data-fullscreen="true"]').waitFor();
  await preview.press('Escape');
  await poll(() => card.page().isClosed(), 'The comment window closed');
  assert.equal(await preview.getAttribute('data-fullscreen'), 'true');
  await preview.press('Escape');
  await frame.locator('.preview[data-fullscreen="false"]').waitFor();
  await preview.press('Control+End');
  await frame.locator('[data-pdf-page="2"]').scrollIntoViewIfNeeded();
  await addReviewComment(frame, frame.locator('[data-pdf-page="2"]'), 44, 'Second page note');
  card = await commentCard(frame);
  await list.getByRole('button', { name: /Page 2.*Second page note/ }).waitFor();
  await list.getByRole('button', { name: /First page note/ }).click();
  card = await commentCard(frame);
  await card.getByText('First page note', { exact: true }).waitFor();
  await frame.locator('.preview[data-current-page="1"]').waitFor();
  const first = list.getByRole('button', { name: /First page note/ });
  const last = list.getByRole('button', { name: /Second page note/ });
  const firstSnippet = first.locator('.pdf-comment-snippet');
  await firstSnippet.locator('mark').waitFor();
  assert.match(await firstSnippet.locator('mark').textContent(), /^LEDG/);
  assert.match(await firstSnippet.textContent(), /annual review/);
  const showContext = popup.getByRole('checkbox', { name: 'Показывать расширенный фрагмент' });
  const highlightedText = await firstSnippet.locator('mark').textContent();
  const expandedText = await firstSnippet.innerText();
  assert.ok(await showContext.isChecked());
  await showContext.press('Space');
  assert.ok(!await showContext.isChecked());
  assert.equal(await firstSnippet.innerText(), highlightedText);
  assert.equal(await firstSnippet.locator('mark').textContent(), highlightedText);
  assert.deepEqual(await firstSnippet.locator('mark').evaluate(mark => {
    const style = getComputedStyle(mark);
    return [style.textDecorationLine, style.backgroundColor, style.color !== getComputedStyle(mark.parentElement).color];
  }), ['none', 'rgba(0, 0, 0, 0)', true]);
  await showContext.check();
  assert.equal(await firstSnippet.innerText(), expandedText);
  const firstKey = await first.getAttribute('data-key');
  const lastKey = await last.getAttribute('data-key');
  const currentMarker = frame.locator('.annotation-marker[aria-current="true"]');
  await first.press('Enter');
  await card.getByText('Second page note', { exact: true }).waitFor();
  assert.equal(await currentMarker.getAttribute('data-key'), lastKey);
  await verifyAttachedComment(frame);
  await last.press('Enter');
  await card.getByText('First page note', { exact: true }).waitFor();
  assert.equal(await currentMarker.getAttribute('data-key'), firstKey);
  await first.press('Shift+Enter');
  await card.getByText('Second page note', { exact: true }).waitFor();
  assert.ok(await last.evaluate(button => button === document.activeElement));
  await last.press('Shift+Enter');
  await card.getByText('First page note', { exact: true }).waitFor();
  await poll(async () => await first.getAttribute('aria-current') === 'true', 'The previous selection reached the comments window');

  const bounds = await tool.evaluate(native => native.getBounds());
  const originalHeight = await popup.evaluate(() => innerHeight);
  await tool.evaluate(native => native.setBounds({ height: 140 }));
  await popup.waitForFunction(height => innerHeight < height, originalHeight);
  const click = await last.evaluate(button => {
    const list = button.closest('ol');
    list.scrollTop = list.scrollHeight;
    const viewport = list.getBoundingClientRect(), row = button.getBoundingClientRect();
    const x = row.left + row.width / 2;
    const y = (Math.max(row.top, viewport.top) + Math.min(row.bottom, viewport.bottom)) / 2;
    return { x, y, bottom: list.scrollTop, visible: button.contains(document.elementFromPoint(x, y)) };
  });
  assert.ok(click.bottom > 0 && click.visible, 'The last row can be clicked at the bottom of the short window');
  // A locator click can scroll a partially visible row before sending the mouse input.
  await popup.mouse.click(click.x, click.y);
  await card.getByText('Second page note', { exact: true }).waitFor();
  await poll(async () => await last.getAttribute('aria-current') === 'true', 'The last row stays selected');
  assert.equal(await list.evaluate(node => node.scrollTop), click.bottom);
  assert.ok(await last.evaluate(button => {
    const row = button.getBoundingClientRect(), viewport = button.closest('ol').getBoundingClientRect();
    return row.bottom <= viewport.bottom + 1 && row.bottom > viewport.top;
  }), 'Clicking the last comment keeps it visible');
  await tool.evaluate((native, initial) => native.setBounds(initial), bounds);
  await popup.keyboard.press('Escape');
  await poll(() => card.page().isClosed(), 'The comment window closed');
  assert.equal(await currentMarker.count(), 0);
  assert.equal(await frame.locator('.active-comment-fragment').count(), 0);
  await list.getByRole('button', { name: /First page note/ }).click();
  card = await commentCard(frame);
  await card.getByRole('button', { name: 'Edit comment' }).click();
  await card.getByRole('textbox', { name: 'Comment text' }).fill('Unsaved draft');
  await card.getByRole('textbox', { name: 'Comment text' }).focus();
  await card.page().keyboard.down('Escape').catch(error => { if (!card.page().isClosed()) throw error; });
  await poll(() => card.page().isClosed(), 'The comment window closed');
  await list.getByRole('button', { name: /First page note/ }).click();
  card = await commentCard(frame);
  await card.getByText('First page note', { exact: true }).waitFor();
  const created = await card.getByText(/^created:/).textContent();
  assert.match(created, /\d{2}\.\d{2}\.\d{2} \d{2}:\d{2}:\d{2}/);
  await card.getByRole('button', { name: 'Edit comment' }).click();
  await card.getByRole('textbox', { name: 'Comment text' }).fill('Revised note');
  await card.getByRole('button', { name: 'Save comment' }).click();
  const row = list.getByRole('button', { name: /Revised note/ });
  await row.waitFor();
  await poll(async () => /edited: \d{2}\.\d{2}\.\d{2} \d{2}:\d{2}:\d{2}/.test(await row.innerText()), 'Last edit has a date and time');
  const metadataLines = () => row.locator('.pdf-comment-meta').evaluate(meta => new Set([...meta.children].map(element => element.offsetTop)).size);
  await tool.evaluate(native => native.setBounds({ width: 580 }));
  await poll(async () => await metadataLines() === 1, 'Author and both dates fit in one line in a wide window');
  await tool.evaluate(native => native.setBounds({ width: 265 }));
  await poll(async () => await metadataLines() === 2, 'The dates wrap to a second line in a narrow window');
  await tool.evaluate((native, initial) => native.setBounds(initial), bounds);
  assert.equal(await card.getByText(/^created:/).textContent(), created);
  await poll(async () => await row.getAttribute('aria-current') === 'true', 'The edited card stays current in the document list');
  await card.getByRole('button', { name: 'Delete comment' }).click();
  await row.waitFor({ state: 'hidden' });
  await frame.locator('.pdf-notice').getByRole('button', { name: 'Undo' }).click();
  await row.waitFor();
  await preview.press('Escape');
  await frame.getByRole('button', { name: /Open comment.*Revised note/ }).press('Enter');
  await poll(async () => await row.getAttribute('aria-current') === 'true', 'Opening a page marker selects its document row');
  await tab(files[1]).click();
  const native = list.getByRole('button', { name: /Original sticky note.*Reviewer/ });
  await native.click();
  const other = await pdfFrame(workbench, basename(files[1]));
  let nativeCard = await commentCard(other);
  assert.match(await nativeCard.getByText(/^created:/).textContent(), /26\.01\.09/);
  assert.match(await nativeCard.getByText(/^edited:/).textContent(), /26\.01\.15/);
  await nativeCard.getByRole('button', { name: 'Delete comment' }).click();
  await popup.getByText('No comments in this document.').waitFor();
  await other.locator('.preview').press('Control+z');
  await native.waitFor();
  await native.click();
  nativeCard = await commentCard(other);
  const removeAll = popup.getByRole('button', { name: 'Удалить все комментарии' });
  const confirmDeletion = popup.getByRole('dialog');
  const deleteAll = async () => {
    await removeAll.click();
    await confirmDeletion.getByRole('button', { name: 'Удалить', exact: true }).click();
    await poll(async () => {
      assert.equal(await popup.locator('.pdf-comments-error').count(), 0, await popup.getByRole('status').textContent());
      return popup.getByText('No comments in this document.').isVisible();
    }, 'All comments disappear from the list');
  };
  await removeAll.click();
  await confirmDeletion.getByRole('button', { name: 'Отмена' }).click();
  await native.waitFor();
  await deleteAll();
  await poll(() => nativeCard.page().isClosed(), 'Deleting all comments closes the active card');
  assert.equal(await popup.title(), 'Comments in ' + basename(files[1]));
  await tab(files[0]).click();
  await row.waitFor();
  await tab(files[1]).click();
  await tab(files[1]).hover();
  await tab(files[1]).locator('.tab-actions .action-label').click();
  await tab(files[1]).waitFor({ state: 'hidden' });
  await reopenPdfInWorkbench(files[1]);
  await tab(files[1]).waitFor();
  const reopened = await pdfFrame(workbench, basename(files[1]));
  await waitForImage(reopened.locator('[data-pdf-page="1"]'));
  await popup.getByText('No comments in this document.').waitFor();
  assert.equal(await reopened.getByRole('button', { name: /^Open comment ·/ }).count(), 0);
  assert.deepEqual(await readFile(files[1]), originalBytes[1]);
  await tab(files[0]).click();
  await row.click();
  card = await commentCard(frame);
  await card.getByRole('textbox').last().fill('Reply inside resolved thread');
  await card.getByRole('button', { name: 'Reply', exact: true }).click();
  await card.getByText('Reply inside resolved thread', { exact: true }).waitFor();
  await card.getByRole('button', { name: 'Resolve', exact: true }).click();
  await row.waitFor({ state: 'hidden' });
  const exportPath = join(run, 'comments.json');
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
  }, exportPath);
  await popup.getByRole('button', { name: 'Выгрузить комментарии в файл' }).click();
  let exported;
  await poll(async () => {
    try { exported = JSON.parse(await readFile(exportPath, 'utf8')); return true; }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; return false; }
  }, 'The comments export is valid UTF-8 JSON');
  const root = exported.comments.find(item => item.text === 'Revised note');
  const reply = exported.comments.find(item => item.text === 'Reply inside resolved thread');
  assert.equal(exported.document, basename(files[0]));
  assert.equal(exported.comments.length, 3);
  assert.ok(root.resolved && reply.resolved);
  assert.equal(reply.threadId, root.id);
  assert.deepEqual(reply.fragment, root.fragment);
  assert.match(root.fragment.match, /^LEDG/);
  assert.ok(Number.isFinite(Date.parse(root.editedAt)));
  await deleteAll();
  await preview.press('Control+Alt+Shift+m');
  assert.equal(await frame.locator('.annotation-marker').count(), 0);
  await frame.locator('.pdf-notice').getByRole('button', { name: 'Undo' }).click();
  await row.waitFor();
  await list.getByRole('button', { name: /Reply inside resolved thread/ }).waitFor();
  await deleteAll();
  const firstTab = tab(files[0]);
  await firstTab.hover();
  await firstTab.locator('.tab-actions .action-label').click();
  await firstTab.waitFor({ state: 'hidden' });
  await reopenPdfInWorkbench(files[0]);
  await firstTab.waitFor();
  const reloaded = await pdfFrame(workbench, basename(files[0]));
  await waitForImage(reloaded.locator('[data-pdf-page="1"]'));
  await reloaded.locator('.preview').press('Control+Alt+Shift+m');
  await popup.getByText('No comments in this document.').waitFor();
  assert.equal(await reloaded.locator('.annotation-marker').count(), 0);
  await reloaded.locator('[style*="mix-blend-mode: multiply"] :is(svg, img)').first().waitFor();
  assert.deepEqual(await readFile(files[0]), originalBytes[0]);
  await chooseMenubarAction(workbench, 'Annotations', 'All Document Comments');
  assert.equal(app.windows().length, 2);
  await popup.getByRole('button', { name: 'Закрыть окно' }).click();
  await poll(() => popup.isClosed(), 'The comments footer closes the window');
  console.log('Document comments follow the PDF, reveal both pages and reflect create, edit, delete and undo with dates.');
  console.log('The comments footer exports anchored and resolved threads and deletes them with undo, retaining PDF highlights.');
}

async function verifyCommentContextPreference(workbench) {
  async function openComments(editor) {
    const frame = await pdfFrame(editor, basename(files[0]));
    await waitForImage(frame.locator('[data-pdf-page="1"]'));
    const opened = app.waitForEvent('window');
    await chooseMenubarAction(editor, 'Annotations', 'All Document Comments');
    const popup = await opened;
    const checkbox = popup.getByRole('checkbox', { name: 'Показывать расширенный фрагмент' });
    await checkbox.waitFor();
    return { popup, checkbox };
  }

  const initial = await openComments(workbench);
  assert.ok(await initial.checkbox.isChecked());
  await initial.checkbox.uncheck();
  await initial.popup.getByRole('button', { name: 'Закрыть окно' }).click();
  await poll(() => initial.popup.isClosed(), 'The comments window closes before reopening');
  const reopened = await openComments(workbench);
  assert.ok(!await reopened.checkbox.isChecked(), 'The unchecked preference survives closing the comments window');

  await app.close();
  app = await launch(workbenchArgs());
  const restarted = await app.firstWindow({ timeout: 60_000 });
  await restarted.getByRole('tab').filter({ hasText: basename(files[0]) }).first().click();
  const restored = await openComments(restarted);
  assert.ok(!await restored.checkbox.isChecked(), 'The unchecked preference survives restarting PDFutl');
  assert.equal(await restored.popup.locator('.pdf-comment-results[data-hide-context]').count(), 1);
  await restored.checkbox.check();
  await restored.popup.getByRole('button', { name: 'Закрыть окно' }).click();
  await poll(() => restored.popup.isClosed(), 'The comments window closes before reopening again');
  const expanded = await openComments(restarted);
  assert.ok(await expanded.checkbox.isChecked());
  assert.equal(await expanded.popup.locator('.pdf-comment-results[data-hide-context]').count(), 0);
  console.log('Comment context preference survives reopening the comments window and restarting PDFutl');
  return restarted;
}

async function verifySearchWindow(workbench, frame, tab) {
  const stage = frame.locator('.preview');
  await waitForImage(frame.locator('[data-pdf-page="1"]'));
  assert.equal(await frame.getByRole('button', { name: 'Search PDF', exact: true }).count(), 0);
  assert.equal(await frame.getByRole('searchbox', { name: 'Find text' }).count(), 0);
  const owner = await app.browserWindow(workbench);
  await stage.focus();
  await workbench.keyboard.press('Control+f');
  const popup = await awaitSearchWindow(frame);
  const window = await app.browserWindow(popup);
  const field = popup.getByRole('searchbox', { name: 'Find text' });
  const results = popup.getByRole('list', { name: 'All matches' });
  const rows = results.getByRole('button');
  await poll(async () => await field.evaluate(node => document.activeElement === node), 'The opened search field has focus');
  assert.equal(await popup.title(), `Find in ${basename(files[0])}`);
  assert.equal(await popup.locator('.pdf-find-titlebar').getAttribute('title'), files[0]);
  assert.equal(await popup.locator('.pdf-find-document-path').count(), 0);
  assert.equal(await popup.locator('.pdf-find-path').textContent(), files[0]);
  assert.deepEqual(await window.evaluate(native => [native.isAlwaysOnTop(), native.isModal(), native.isResizable()]), [false, false, true]);
  await verifyOwnedWindow(owner, window);
  const initialBounds = await window.evaluate(native => native.getBounds());
  await window.evaluate((native, bounds) => native.setBounds({
    x: bounds.x + 30, y: bounds.y + 24, width: bounds.width + 70, height: bounds.height + 35,
  }), initialBounds);
  await poll(async () => {
    const bounds = await window.evaluate(native => native.getBounds());
    return bounds.x === initialBounds.x + 30 && bounds.width === initialBounds.width + 70;
  }, 'The floating window can be moved and resized');
  const dragRegions = await popup.locator('.pdf-find-titlebar').evaluate(header => {
    const bounds = header.getBoundingClientRect();
    const filename = header.querySelector('.pdf-find-filename').getBoundingClientRect();
    const close = header.querySelector('.pdf-find-close').getBoundingClientRect();
    const y = bounds.top + bounds.height / 2;
    return [bounds.left + 5, filename.left + filename.width / 2, bounds.left + bounds.width / 2,
      close.left - 5, close.left + close.width / 2].map(x => {
      let node = document.elementFromPoint(x, y);
      while (header.contains(node)) {
        const region = getComputedStyle(node).getPropertyValue('-webkit-app-region');
        if (region === 'no-drag' || region === 'drag') return region;
        node = node.parentElement;
      }
    });
  });
  assert.deepEqual(dragRegions, ['drag', 'drag', 'drag', 'drag', 'no-drag'],
    'The entire title bar including the filename is draggable, with a clickable close button');
  await field.fill('LEDGER');
  await popup.getByText('1 of 3', { exact: true }).waitFor();
  await popup.screenshot({ path: join(run, 'find-window.png') });
  const expandedBounds = await window.evaluate(native => native.getBounds());
  await window.evaluate((native, height) => native.setBounds({ height }), 168);
  await poll(() => results.evaluate(list => list.scrollHeight > list.clientHeight), 'Results scroll after shrinking the window');
  const scrollbar = await results.evaluate(list => {
    const rail = getComputedStyle(list, '::-webkit-scrollbar');
    const track = getComputedStyle(list, '::-webkit-scrollbar-track');
    const thumb = getComputedStyle(list, '::-webkit-scrollbar-thumb');
    const probe = list.firstElementChild;
    const originalColor = probe.style.backgroundColor;
    probe.style.backgroundColor = 'var(--vscode-scrollbarSlider-background, #80808066)';
    const themeColor = getComputedStyle(probe).backgroundColor;
    probe.style.backgroundColor = originalColor;
    return { width: rail.width, track: track.backgroundColor, radius: thumb.borderTopLeftRadius,
      thumb: thumb.backgroundColor, themeColor };
  });
  assert.deepEqual(scrollbar, { width: '8px', track: 'rgba(0, 0, 0, 0)', radius: '999px',
    thumb: scrollbar.themeColor, themeColor: scrollbar.themeColor });
  assert.equal(await window.evaluate(native => native.getBackgroundColor()), '#242424', 'Native resize uses the Darcula background');
  await popup.screenshot({ path: join(run, 'find-window-scrollbar.png') });
  await window.evaluate((native, bounds) => native.setBounds(bounds), expandedBounds);
  await field.press('Enter');
  await popup.getByRole('button', { name: 'Next match' }).click();
  await popup.getByText('2 of 3', { exact: true }).waitFor();
  await rows.last().click();
  await popup.getByText('3 of 3', { exact: true }).waitFor();
  await frame.locator('.preview[data-current-page="2"]').waitFor();
  assert.equal(await rows.last().getAttribute('aria-current'), 'true');
  await rows.first().press('Enter');
  await popup.getByText('2 of 3', { exact: true }).waitFor();
  assert.ok(await rows.nth(1).evaluate(row => document.activeElement === row));
  await popup.keyboard.press('Enter');
  await popup.getByText('3 of 3', { exact: true }).waitFor();
  await frame.locator('.preview[data-current-page="2"]').waitFor();
  assert.ok(await rows.last().evaluate(row => document.activeElement === row));
  await popup.keyboard.press('Enter');
  await popup.getByText('1 of 3', { exact: true }).waitFor();
  await popup.keyboard.press('Shift+Enter');
  await popup.getByText('3 of 3', { exact: true }).waitFor();
  assert.ok(await rows.last().evaluate(row => document.activeElement === row));
  await field.press('Shift+Enter');
  await popup.getByText('2 of 3', { exact: true }).waitFor();
  assert.ok(await field.evaluate(node => document.activeElement === node));
  const optionsButton = popup.getByRole('button', { name: 'Search options' });
  const caseOption = popup.getByRole('checkbox', { name: 'Match case' });
  await optionsButton.click();
  await caseOption.check();
  await popup.getByText('1 of 3', { exact: true }).waitFor();
  await caseOption.uncheck();
  await poll(async () => await optionsButton.getAttribute('data-active') === 'false', 'The test restores the default case filter');
  await popup.getByText('1 of 3', { exact: true }).waitFor();
  await optionsButton.click();
  await popup.getByRole('group', { name: 'Search options' }).waitFor({ state: 'hidden' });

  await owner.evaluate(native => native.focus());
  await poll(async () => await owner.evaluate(native => native.isFocused()), 'The document can take keyboard focus under its tool window');
  await tab.focus();
  await workbench.keyboard.press('Control+f');
  await poll(async () => await window.evaluate(native => native.isFocused()), 'Ctrl+F raises the existing search window');
  assert.equal(await app.windows().length, 2);
  assert.equal(await field.inputValue(), 'LEDGER');
  assert.ok(await field.evaluate(node => document.activeElement === node));

  const otherTab = workbench.locator('.tab').filter({ hasText: basename(files[1]) }).first();
  await owner.evaluate(native => native.focus());
  await otherTab.click();
  await poll(async () => await popup.title() === `Find in ${basename(files[1])}`, 'The open search follows the active PDF tab');
  await popup.getByText('1 of 1', { exact: true }).waitFor();
  assert.equal(await field.inputValue(), 'LEDGER');
  assert.equal(await popup.locator('.pdf-find-titlebar').getAttribute('title'), files[1]);
  assert.equal(await owner.evaluate(native => native.isFocused()), true, 'Following the current PDF leaves the main window focused');
  const otherFrame = await pdfFrame(workbench, basename(files[1]));
  await waitForImage(otherFrame.locator('[data-pdf-page="1"]'));
  await otherTab.focus();
  await workbench.keyboard.press('Control+f');
  await poll(async () => await window.evaluate(native => native.isFocused()), 'Ctrl+F raises the same popup on the new PDF');
  assert.equal(await awaitSearchWindow(otherFrame), popup);
  await verifySearchAcrossWindows(workbench, popup, window);
  await popup.getByRole('button', { name: 'Close search' }).click();
  await poll(() => popup.isClosed(), 'Closing search leaves the document open');
  await chooseMenubarAction(workbench, 'Edit', 'Find');
  const menuPopup = await awaitSearchWindow(otherFrame);
  assert.equal(await menuPopup.title(), `Find in ${basename(files[1])}`);
  const freshField = menuPopup.getByRole('searchbox');
  await freshField.fill('LEDGER');
  const result = menuPopup.getByRole('list', { name: 'All matches' }).getByRole('button').first();
  await pressSearchEscape(menuPopup, result);
  console.log('The search window moves, resizes, stays above the document and follows its minimize/restore state, and returns with Ctrl+F');
}

async function verifySearchAcrossWindows(workbench, popup, searchWindow) {
  const file = join(run, 'another-window.pdf');
  await copyFile(files[1], file);
  const owner = await app.browserWindow(workbench);
  await owner.evaluate(native => native.focus());
  const opened = app.waitForEvent('window');
  await workbench.keyboard.press('Control+Shift+n');
  const secondWorkbench = await opened;
  const secondNative = await app.browserWindow(secondWorkbench);
  try {
    await popup.getByText('No PDF selected', { exact: true }).waitFor();
    assert.equal(await popup.getByRole('searchbox').inputValue(), 'LEDGER');
    await app.evaluate(({ dialog }, path) => {
      globalThis.pdfutlSearchOpenDialog = dialog.showOpenDialog;
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, file);
    try {
      await secondWorkbench.bringToFront();
      await chooseMenubarAction(secondWorkbench, 'File', 'Open File...');
      const frame = await pdfFrame(secondWorkbench, basename(file));
      await waitForImage(frame.locator('[data-pdf-page="1"]'));
      await poll(async () => await popup.title() === `Find in ${basename(file)}`, 'The same popup follows a PDF in another workbench window');
      await popup.getByText('1 of 1', { exact: true }).waitFor();
      assert.equal(await popup.locator('.pdf-find-titlebar').getAttribute('title'), file);
      await frame.locator('.preview').focus();
      await secondWorkbench.keyboard.press('Control+f');
      await poll(async () => await searchWindow.evaluate(native => native.isFocused()), 'Ctrl+F in another window raises the same popup');
      assert.equal(app.windows().length, 3);
      await owner.evaluate(native => native.focus());
      await poll(async () => await popup.title() === `Find in ${basename(files[1])}`, 'Focusing the first workbench restores its PDF as the search target');
    } finally {
      await app.evaluate(({ dialog }) => { dialog.showOpenDialog = globalThis.pdfutlSearchOpenDialog; });
    }
  } finally {
    await secondNative.evaluate(native => native.close());
  }
}

async function verifyEditorToolbar(workbench, frame, file) {
  const group = workbench.locator('.editor-group-container.active');
  await group.locator('.breadcrumbs-control').waitFor({ state: 'hidden' });
  const label = group.locator('.tab.active .tab-label');
  await workbench.getByRole('menubar').hover();
  await label.getByText(basename(file), { exact: true }).hover();
  await workbench.locator('.monaco-hover').filter({ hasText: file }).waitFor();
  await closeSearch(frame);
  const mode = workbench.locator('.part.statusbar').getByRole('button', { name: 'Choose editor mode' });
  const zoom = pdfZoomControls(workbench);
  await zoom.waitFor();
  await mode.click();
  const menu = workbench.locator('.context-view .monaco-menu');
  await menu.getByText(/^PDF Viewer/).waitFor();
  await menu.getByText('Text Editor', { exact: true }).waitFor();
  await menu.getByText(/Set Default for.*\.pdf/).waitFor();
  await workbench.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  console.log('The PDF tab shows its full path on hover and the toolbar opens the native editor mode menu');
}

async function verifySearchOptions(frame) {
  const popup = await openPdfTools(frame);
  const field = popup.getByRole('searchbox', { name: 'Find text' });
  const options = popup.getByRole('button', { name: 'Search options' });
  const menu = popup.getByRole('group', { name: 'Search options' });
  assert.ok(!await menu.isVisible());

  for (const { query, label, before, after } of [
    { query: 'ledger', label: 'Match case', before: '1 of 3', after: 'No matches' },
    { query: 'LEDG', label: 'Whole word', before: '1 of 3', after: 'No matches' },
    { query: 'L.DGER', label: 'Regular expression', before: 'No matches', after: '1 of 3' },
  ]) {
    await field.fill(query);
    await popup.getByText(before, { exact: true }).waitFor();
    await options.click();
    const option = menu.getByRole('checkbox', { name: label });
    await option.check();
    await popup.getByText(after, { exact: true }).waitFor();
    assert.equal(await options.getAttribute('data-active'), 'true');
    await option.uncheck();
    await popup.getByText(before, { exact: true }).waitFor();
    if (label === 'Regular expression') {
      await pressSearchEscape(popup, option);
      const reopened = await openPdfTools(frame);
      await pressSearchEscape(reopened, reopened.getByRole('searchbox'));
    } else await options.click();
  }
  console.log('Each search option is available and applies from a separate dropdown');
}

async function verifyPdf(frame) {
  const pageImage = frame.locator('[data-pdf-page="1"]');
  if (!viewerOnly) {
    await verifySearchOptions(frame);
    const popup = await findInPdf(frame, 'Third LEDGER detail');
    const find = popup.getByRole('searchbox', { name: 'Find text' });
    await popup.getByText('1 of 1', { exact: true }).waitFor();
    await frame.locator('.preview[data-current-page="2"]').waitFor();
    await jumpToPage(frame, 1);
    await find.fill('LEDGER');
    await find.press('Enter');
    await popup.getByText('1 of 3', { exact: true }).waitFor();
    const matches = popup.getByRole('list', { name: 'All matches' });
    const rows = matches.getByRole('button');
    assert.equal(await rows.count(), 3);
    const counter = popup.locator('.pdf-find-count');
    const before = await readingPosition(frame);
    await counter.click();
    await matches.waitFor({ state: 'hidden' });
    await counter.click();
    await matches.waitFor();
    assert.deepEqual(await readingPosition(frame), before, 'Showing the separate results leaves the document in place');
    for (const index of [2, 3, 1]) {
      await find.press('Enter');
      await popup.getByText(`${index} of 3`, { exact: true }).waitFor();
      assert.equal(await rows.nth(index - 1).getAttribute('aria-current'), 'true');
      await verifyUncoveredMatch(frame);
    }
    await rows.last().click();
    await popup.getByText('3 of 3', { exact: true }).waitFor();
    await rows.first().click();
    await popup.getByText('1 of 3', { exact: true }).waitFor();
    await closeSearch(frame);
    await waitForImage(pageImage);
    const highlightPaints = await searchHighlightPaints(frame);
    assert.notEqual(highlightPaints.active.style, highlightPaints.other.style);
    await checkHighlightPixels(frame, pageImage, highlightPaints);
  }
  if (!viewerOnly) await jumpToPage(frame, 1);
  await addReviewComment(frame, pageImage, 44, 'Verified review comment');
  await (await commentCard(frame)).getByRole('button', { name: 'Close comment card' }).click();
  console.log('Selected text with the mouse and added a PDF highlight comment');
  if (viewerOnly) return;

  const zoom = pdfZoomControls(frame.page());
  const zoomField = zoom.getByRole('textbox', { name: 'Zoom percent' });
  const initialZoom = Number.parseInt(await zoomField.inputValue(), 10);
  await zoom.getByRole('button', { name: 'Zoom out' }).click();
  await poll(async () => Number.parseInt(await zoomField.inputValue(), 10) < initialZoom, 'Zoom out from the status bar');
  const zoomedOut = Number.parseInt(await zoomField.inputValue(), 10);
  await zoom.getByRole('button', { name: 'Zoom in' }).click();
  await poll(async () => Number.parseInt(await zoomField.inputValue(), 10) > zoomedOut, 'Zoom in from the status bar');
  for (const percent of ['25', '4000']) {
    await zoomField.fill(percent);
    await zoomField.press('Enter');
    await poll(async () => await zoomField.inputValue() === `${percent}%`, `Applied zoom ${percent}%`);
  }
  if (!viewerOnly) {
    const popup = await findInPdf(frame, 'LEDGER');
    await popup.getByText('1 of 3', { exact: true }).waitFor();
    await popup.getByRole('button', { name: 'Next match' }).click();
    await popup.getByText('2 of 3', { exact: true }).waitFor();
    await verifyUncoveredMatch(frame, { allowClipping: true });
    assert.equal(await zoomField.inputValue(), '4000%');
    await closeSearch(frame);
  }
  const tiles = () => frame.locator('.page-art img').evaluateAll(images => images.filter(img => img.style.width.endsWith('px')).map(img => ({
    complete: img.complete, width: img.naturalWidth, height: img.naturalHeight, styleWidth: img.style.width,
  })));
  await poll(async () => (await tiles()).some(tile => tile.complete && tile.width > 0 && tile.height > 0), 'Rendered high zoom image tiles');
  await frame.page().screenshot({ path: join(run, 'zoom-4000.png') });
  console.log('25% and 4000% with rendered PDF tiles');
}

async function verifyUncoveredMatch(frame, { allowClipping = false } = {}) {
  const { active } = await searchHighlightPaints(frame);
  await poll(() => frame.evaluate(({ allowClipping, active }) => {
    const stage = document.querySelector('.stage').getBoundingClientRect();
    const match = Array.from(document.querySelectorAll('.search-background div > div'))
      .find(node => getComputedStyle(node).backgroundColor === active);
    if (!match) return false;
    const { top, bottom, left, right } = match.getBoundingClientRect();
    if (allowClipping) return top < stage.bottom && bottom > stage.top && right > stage.left && left < stage.right;
    return top >= stage.top && bottom <= stage.bottom && left >= stage.left && right <= stage.right;
  }, { allowClipping, active: active.style }), 'The current PDF match is visible with the results open');
}

async function addReviewComment(frame, pageImage, y, text) {
  await selectReviewText(frame, pageImage, y);
  await frame.getByRole('button', { name: 'Comment on selection' }).click();
  let card = await commentCard(frame);
  await card.getByRole('textbox', { name: 'Comment text' }).fill(text);
  await card.getByRole('button', { name: 'Add comment' }).click();
  await card.getByText(text, { exact: true }).waitFor();
}

async function selectReviewText(frame, pageImage, y) {
  await waitForImage(pageImage);
  const box = await pageImage.boundingBox();
  assert.ok(box);
  const scale = box.width / 440;
  const mouse = frame.page().mouse;
  await mouse.move(box.x + 37 * scale, box.y + y * scale);
  await mouse.down();
  await mouse.move(box.x + 137 * scale, box.y + (y + 3) * scale, { steps: 10 });
  await mouse.up();
}

async function searchHighlightPaints(frame) {
  return frame.evaluate(() => {
    const probe = document.createElement('span');
    document.body.append(probe);
    const context = new OffscreenCanvas(1, 1).getContext('2d');
    const sample = variable => {
      probe.style.backgroundColor = `var(${variable})`;
      const style = getComputedStyle(probe).backgroundColor;
      context.fillStyle = 'white';
      context.fillRect(0, 0, 1, 1);
      context.fillStyle = style;
      context.fillRect(0, 0, 1, 1);
      return { style, rgb: [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)] };
    };
    const paints = {
      active: sample('--epdf-search-highlight-active'),
      other: sample('--epdf-search-highlight'),
    };
    probe.remove();
    return paints;
  });
}

async function checkHighlightPixels(frame, pageImage, paints) {
  const matchShapes = pageImage.locator('.search-background div > div, .search-background polygon');
  const visible = frame.page().viewportSize() ?? await frame.page().evaluate(() => ({ width: innerWidth, height: innerHeight }));
  for (const { style, rgb } of Object.values(paints)) {
    let clip;
    for (const shape of await matchShapes.all()) {
      const matches = await shape.evaluate((node, color) => {
        const style = getComputedStyle(node);
        return style.fill === color || style.backgroundColor === color;
      }, style);
      if (!matches) continue;
      const box = await shape.boundingBox();
      if (box && box.y >= 0 && box.x >= 0 && box.y + box.height <= visible.height && box.x + box.width <= visible.width) {
        clip = box;
        break;
      }
    }
    assert.ok(clip, `Visible highlight shape ${style}`);
    const screenshot = await frame.page().screenshot({ clip });
    const pixels = await frame.evaluate(async ({ bytes, rgb }) => {
      const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0);
      const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
      let color = 0;
      let black = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (rgb.every((value, channel) => Math.abs(data[i + channel] - value) <= 2)) color++;
        if (data[i] < 20 && data[i + 1] < 20 && data[i + 2] < 20) black++;
      }
      return { color, black };
    }, { bytes: Array.from(screenshot), rgb });
    assert.ok(pixels.color > 0 && pixels.black > 0, `${style} must coexist with black glyph pixels: ${JSON.stringify(pixels)}`);
  }
}

async function waitForImage(page) {
  await poll(async () => page.evaluate(node => Array.from(node.querySelectorAll('img')).some(img => img.complete && img.naturalWidth > 0)), 'PDF bitmap loaded');
}

async function poll(check, description, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 120));
  }
  throw new Error(`Timed out: ${description}`);
}
