import os, subprocess, time, uno
from com.sun.star.beans import PropertyValue

OUT = '/out'
PWD = 'Пароль 2026'
GHP = 'ghp_' + 'R' * 36
AKIA = 'AKIAQ7RT2MXL5PZ8WN3D'

def P(name, value):
    p = PropertyValue(); p.Name = name; p.Value = value; return p

proc = subprocess.Popen(['soffice', '--headless', '--invisible', '--norestore', '--nologo', '--nodefault',
                         '-env:UserInstallation=file:///tmp/lo', '--accept=socket,host=127.0.0.1,port=2002;urp;'])
local = uno.getComponentContext()
resolver = local.ServiceManager.createInstanceWithContext('com.sun.star.bridge.UnoUrlResolver', local)
for _ in range(120):
    try:
        ctx = resolver.resolve('uno:socket,host=127.0.0.1,port=2002;urp;StarOffice.ComponentContext'); break
    except Exception:
        time.sleep(1)
desktop = ctx.ServiceManager.createInstanceWithContext('com.sun.star.frame.Desktop', ctx)

def new(kind):
    return desktop.loadComponentFromURL('private:factory/' + kind, '_blank', 0, (P('Hidden', True),))

def save(doc, name, filt, pwd=None, data=None):
    if os.path.exists(OUT + '/' + name) or os.path.exists(OUT + '/' + name.replace('.render.pdf', '.render.txt')):
        return
    props = [P('FilterName', filt), P('Overwrite', True)]
    if pwd: props.append(P('Password', pwd))
    if data: props.append(P('FilterData', uno.Any('[]com.sun.star.beans.PropertyValue', tuple(P(k, v) for k, v in data.items()))))
    uno.invoke(doc, 'storeToURL', ('file://' + OUT + '/' + name, tuple(props)))
    print('wrote', name, flush=True)

def writer(body):
    doc = new('swriter')
    t = doc.Text
    t.insertString(t.getEnd(), body, False)
    return doc

def select(doc, start, length):
    c = doc.Text.createTextCursor(); c.gotoStart(False); c.goRight(start, False); c.goRight(length, True); return c

W = {'odt': 'writer8', 'docx': 'MS Word 2007 XML', 'doc': 'MS Word 97'}

# --- Encrypted, as "Save with password" ---
d = writer('Ключ выкладки: ' + GHP)
for ext, f in W.items(): save(d, 'enc.' + ext, f, PWD)
save(d, 'plain.odt', 'writer8'); save(d, 'plain.docx', W['docx']); save(d, 'plain.pdf', 'writer_pdf_Export')
save(d, 'enc-user.pdf', 'writer_pdf_Export', data={'EncryptFile': True, 'DocumentOpenPassword': PWD})
save(d, 'enc-owner.pdf', 'writer_pdf_Export', data={'RestrictPermissions': True, 'PermissionPassword': PWD,
     'EnableCopyingOfContent': False, 'Printing': 0, 'Changes': 0})
d.close(True)

c = new('scalc'); c.Sheets.getByIndex(0).getCellByPosition(0, 0).setString('Ключ: ' + GHP)
for ext, f in {'ods': 'calc8', 'xlsx': 'Calc MS Excel 2007 XML', 'xls': 'MS Excel 97'}.items(): save(c, 'enc.' + ext, f, PWD)
c.close(True)

p = new('simpress')
slide = p.DrawPages.getByIndex(0)
shape = p.createInstance('com.sun.star.drawing.TextShape')
slide.add(shape)
s = uno.createUnoStruct('com.sun.star.awt.Size'); s.Width = 15000; s.Height = 3000; shape.setSize(s)
shape.setString('Ключ: ' + GHP)
for ext, f in {'odp': 'impress8', 'pptx': 'Impress MS PowerPoint 2007 XML', 'ppt': 'MS PowerPoint 97'}.items(): save(p, 'enc.' + ext, f, PWD)
p.close(True)

# --- The same documents without a password, in the legacy formats ---
d = writer('Ключ выкладки: ' + GHP)
save(d, 'plain.doc', W['doc'])
d.close(True)
c = new('scalc'); c.Sheets.getByIndex(0).getCellByPosition(0, 0).setString('Ключ: ' + GHP)
save(c, 'plain.xls', 'MS Excel 97')
c.close(True)
p = new('simpress')
shape = p.createInstance('com.sun.star.drawing.TextShape')
p.DrawPages.getByIndex(0).add(shape)
s = uno.createUnoStruct('com.sun.star.awt.Size'); s.Width = 15000; s.Height = 3000; shape.setSize(s)
shape.setString('Ключ: ' + GHP)
save(p, 'plain.ppt', 'MS PowerPoint 97')
p.close(True)

# --- Hidden and look-alike text inside a token (AKIA + 16: any split misses) ---
prefix = 'Ключ доступа: '
split_at = len(prefix) + 10
def split_case(name, apply):
    d = writer(prefix + AKIA[:10] + 'XYZ' + AKIA[10:] + ' конец')
    apply(d, select(d, split_at, 3))
    for ext in ('odt', 'docx'): save(d, name + '.' + ext, W[ext])
    save(d, name + '.render.pdf', 'writer_pdf_Export')
    d.close(True)

def char_style(d, sel):
    st = d.createInstance('com.sun.star.style.CharacterStyle')
    d.StyleFamilies.getByName('CharacterStyles').insertByName('Скрытый', st)
    st.CharHidden = True
    sel.CharStyleName = 'Скрытый'
def direct_hidden(d, sel): sel.CharHidden = True
def white(d, sel): sel.CharColor = 0xFFFFFF
def tiny(d, sel): sel.CharHeight = 1
def para_style_hidden(d, sel):
    st = d.createInstance('com.sun.star.style.CharacterStyle')
    d.StyleFamilies.getByName('CharacterStyles').insertByName('Служебный', st)
    st.CharHidden = True
    sel.CharStyleName = 'Служебный'
    sel.CharHidden = False  # direct "not hidden" overridden? keep style effect only
split_case('split-charstyle', char_style)
split_case('split-direct', direct_hidden)
split_case('split-white', white)
split_case('split-1pt', tiny)
def parent_style(d, sel):
    styles = d.StyleFamilies.getByName('CharacterStyles')
    base = d.createInstance('com.sun.star.style.CharacterStyle')
    styles.insertByName('Служебный', base)
    base.CharHidden = True
    child = d.createInstance('com.sun.star.style.CharacterStyle')
    styles.insertByName('Примечание', child)
    child.ParentStyle = 'Служебный'
    sel.CharStyleName = 'Примечание'
def paragraph_style(d, sel):
    st = d.createInstance('com.sun.star.style.ParagraphStyle')
    d.StyleFamilies.getByName('ParagraphStyles').insertByName('Скрытый абзац', st)
    st.CharHidden = True
    whole = d.Text.createTextCursor(); whole.gotoStart(False); whole.gotoEnd(True)
    whole.ParaStyleName = 'Скрытый абзац'
    whole.CharHidden = False
    sel.setPropertyToDefault('CharHidden')
split_case('split-charstyle-parent', parent_style)
split_case('split-parastyle', paragraph_style)

# Whole token hidden from the reader but present in the file.
def whole_case(name, apply):
    d = writer('Отчёт за неделю. ' + AKIA + ' Конец.')
    apply(d, select(d, len('Отчёт за неделю. '), len(AKIA)))
    for ext in ('odt', 'docx'): save(d, name + '.' + ext, W[ext])
    d.close(True)
whole_case('whole-white', white)
whole_case('whole-1pt', tiny)
whole_case('whole-charstyle', char_style)

# Places outside the body.
d = writer('Тело документа без секретов.')
ps = d.StyleFamilies.getByName('PageStyles').getByName(d.Text.getStart().PageStyleName)
ps.HeaderIsOn = True; ps.HeaderText.setString('Колонтитул ' + AKIA)
for ext in ('odt', 'docx'): save(d, 'header.' + ext, W[ext])
d.close(True)
d = writer('Тело документа без секретов.')
ps = d.StyleFamilies.getByName('PageStyles').getByName(d.Text.getStart().PageStyleName)
ps.FooterIsOn = True; ps.FooterText.setString('Нижний ' + AKIA)
for ext in ('odt', 'docx'): save(d, 'footer.' + ext, W[ext])
d.close(True)
d = writer('Тело со сноской')
fn = d.createInstance('com.sun.star.text.Footnote')
d.Text.insertTextContent(d.Text.getEnd(), fn, False)
fn.insertString(fn.getEnd(), 'Сноска ' + AKIA, False)
for ext in ('odt', 'docx'): save(d, 'footnote.' + ext, W[ext])
d.close(True)
d = writer('Тело со скрытым полем ')
hf = d.createInstance('com.sun.star.text.textfield.HiddenText')
hf.Condition = '1'; hf.Content = AKIA
d.Text.insertTextContent(d.Text.getEnd(), hf, False)
for ext in ('odt', 'docx'): save(d, 'hiddenfield.' + ext, W[ext])
d.close(True)
d = writer('Тело с полем документа ')
master = d.createInstance('com.sun.star.text.fieldmaster.User')
master.Name = 'ключ'; master.Content = AKIA
uf = d.createInstance('com.sun.star.text.textfield.User'); uf.attachTextFieldMaster(master); uf.IsVisible = False
d.Text.insertTextContent(d.Text.getEnd(), uf, False)
for ext in ('odt', 'docx'): save(d, 'userfield.' + ext, W[ext])
d.close(True)
d = writer('Тело со свойствами')
d.DocumentProperties.Description = 'Описание ' + AKIA
for ext in ('odt', 'docx'): save(d, 'props-description.' + ext, W[ext])
d.close(True)
d = writer('Тело со свойствами')
d.DocumentProperties.UserDefinedProperties.addProperty('Ключ', 0, AKIA)
for ext in ('odt', 'docx'): save(d, 'props-custom.' + ext, W[ext])
d.close(True)
d = writer('Ссылка: вебхук')
c2 = select(d, len('Ссылка: '), len('вебхук'))
c2.HyperLinkURL = 'https://hooks.example.test/in?key=' + AKIA
for ext in ('odt', 'docx'): save(d, 'hyperlink.' + ext, W[ext])
d.close(True)

# --- Review: a key edited with change tracking on ---
def tracked(name, edit):
    d = writer(prefix + AKIA + ' конец')
    d.RecordChanges = True
    edit(d)
    for ext in ('odt', 'docx'): save(d, name + '.' + ext, W[ext])
    save(d, name + '.render.pdf', 'writer_pdf_Export')
    d.close(True)
tracked('track-del1', lambda d: select(d, len(prefix) + 9, 1).setString(''))
def ins(d):
    c = select(d, len(prefix) + 9, 0); d.Text.insertString(c, 'Z', False)
tracked('track-ins1', ins)
tracked('track-replace1', lambda d: select(d, len(prefix) + 9, 1).setString('Z'))
tracked('track-delall', lambda d: select(d, len(prefix), len(AKIA)).setString(''))

# --- The same documents in Word 97-2003: each ODT opened and saved as .doc ---
for name in ('footer', 'footnote', 'header', 'hiddenfield', 'hyperlink', 'props-custom', 'props-description', 'split-charstyle',
             'split-direct', 'split-white', 'track-del1', 'track-delall', 'track-ins1', 'track-replace1', 'userfield', 'whole-charstyle'):
    if os.path.exists(OUT + '/' + name + '.doc'): continue
    d = desktop.loadComponentFromURL('file://' + OUT + '/' + name + '.odt', '_blank', 0, (P('Hidden', True),))
    save(d, name + '.doc', W['doc'])
    d.close(True)

# Word 97-2003 saved straight from the document: fields and hidden text inside the key.
def word97(name, body, edit):
    d = writer(body)
    edit(d)
    save(d, name + '.doc', W['doc'])
    save(d, name + '.render.pdf', 'writer_pdf_Export')
    d.close(True)
def field(kind, **values):
    def edit(d):
        f = d.createInstance('com.sun.star.text.textfield.' + kind)
        for key, value in values.items(): setattr(f, key, value)
        d.Text.insertTextContent(select(d, split_at, 0), f, False)
    return edit
word97('h1-hiddentext', prefix + AKIA + ' конец', field('HiddenText', Condition='1', Content='XYZ'))
word97('h2-conditional', prefix + AKIA + ' конец', field('ConditionalText', Condition='1', TrueContent='', FalseContent='XYZ'))
word97('h4-charstyle', prefix + AKIA[:10] + 'XYZ' + AKIA[10:] + ' конец', lambda d: char_style(d, select(d, split_at, 3)))
word97('h5-direct', prefix + AKIA[:10] + 'XYZ' + AKIA[10:] + ' конец', lambda d: direct_hidden(d, select(d, split_at, 3)))

try:
    d = writer('Тело с комментарием')
    ann = d.createInstance('com.sun.star.text.textfield.Annotation')
    ann.Author = 'Рецензент'; ann.Content = 'Комментарий ' + AKIA
    d.Text.insertTextContent(d.Text.getEnd(), ann, False)
    for ext in ('odt', 'docx'): save(d, 'comment.' + ext, W[ext])
    d.close(True)
except Exception as error:
    print('comment failed', error, flush=True)
    raise SystemExit(0)
desktop.terminate()
proc.wait(timeout=60)
