import {createHash} from 'node:crypto';
import {posix as path} from 'node:path';
import {invalidProvider} from './fields';
import type {ProviderDocument} from './index';
import {elements,relationships,richString,withWorkbook,type WorkbookArchive} from './workbook-archive';
import {addUpdates,boardRows,sheetRows} from './workbook-rows';

export function convertMondayWorkbook(archive: Buffer): Promise<ProviderDocument> {
  return withWorkbook(archive,async book => {
    const {board,updates,shared,date1904} = await workbookLayout(book);
    const sharedStrings = shared ? elements(await book.part(shared,'sst'),'si').map(richString) : [];
    const digest = createHash('sha256').update(archive).digest('hex');
    const issues = boardRows(sheetRows(await book.part(board,'worksheet'),sharedStrings),date1904,'workbook:'+digest);
    if (updates) addUpdates(issues,sheetRows(await book.part(updates,'worksheet'),sharedStrings),date1904);
    return {issues:issues.map(row => row.issue),lineNumbers:issues.map(row => row.line)};
  });
}

export async function workbookLayout(book:WorkbookArchive) {
    const packageRelationships = await book.part('_rels/.rels','Relationships');
    const workbookPath = relationships(packageRelationships,'[Content_Types].xml').find(item => item.type === 'officeDocument')?.target;
    if (!workbookPath) throw invalidProvider();
    const workbook = await book.part(workbookPath,'workbook');
    const relPath = path.join(path.dirname(workbookPath),'_rels',path.basename(workbookPath)+'.rels');
    const files = relationships(await book.part(relPath,'Relationships'),workbookPath);
    const sheets = elements(elements(workbook,'sheets')[0],'sheet');
    const fileById = new Map(files.filter(item => item.type === 'worksheet').map(item => [item.id,item.target]));
    const main = sheets[0];
    const board = main && fileById.get(main.getAttribute('r:id') ?? '');
    if (!board) throw invalidProvider();
    const date1904 = /^(?:1|true)$/u.test(elements(workbook,'workbookPr')[0]?.getAttribute('date1904') ?? '');
    const updates = sheets.find(sheet => sheet.getAttribute('name')?.toLowerCase().endsWith('-updates'));
    const updatesFile = updates && fileById.get(updates.getAttribute('r:id') ?? '');
    return {board,updates:updatesFile,shared:files.find(item => item.type === 'sharedStrings')?.target,date1904};
}
