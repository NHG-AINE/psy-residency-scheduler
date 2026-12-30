"""Export by patching the original XLSX parts; unrelated ZIP entries stay intact."""
from copy import deepcopy
from io import BytesIO
import posixpath
import re
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape, quoteattr
from zipfile import ZipFile

from openpyxl import load_workbook
from openpyxl.utils import column_index_from_string, get_column_letter

if __package__:
    from .request_preferences import parse_request_period
    from .workbook_import import POSTING_REMARK, REMARK_START, REMARK_END, WorkbookError, header, month_number, normalized_posting_label, parse_workbook, posting_catalogue
else:
    from request_preferences import parse_request_period
    from workbook_import import POSTING_REMARK, REMARK_START, REMARK_END, WorkbookError, header, month_number, normalized_posting_label, parse_workbook, posting_catalogue

MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
DOCREL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
VML = 'urn:schemas-microsoft-com:vml'
OFFICE = 'urn:schemas-microsoft-com:office:office'
EXCEL = 'urn:schemas-microsoft-com:office:excel'
MONTH_ABBREVIATIONS = ('Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec')


def _ref(source):
    return source.get('sheet'), source.get('row')


def _append(xml, tag, fragment):
    """Insert without reserialising namespaces, extensions or existing objects."""
    closing = rf'</(?:\w+:)?{tag}\s*>'
    if not re.search(closing, xml):
        xml = re.sub(rf'<((?:\w+:)?{tag})\b([^>]*)/>', r'<\1\2></\1>', xml, count=1)
    if not re.search(closing, xml):
        raise WorkbookError(f'Missing workbook XML container: {tag}.')
    return re.sub(closing, lambda m: fragment + m[0], xml, count=1)


def _text_cell(coord, value, style=None):
    attributes = f' r={quoteattr(coord)}' + (f' s={quoteattr(str(style))}' if style is not None else '')
    return f'<c{attributes} t="inlineStr"><is><t xml:space="preserve">{escape(value)}</t></is></c>'


def _set_cell(xml, coord, value=None, style=None, *, clear=False):
    pattern = rf'<(?:\w+:)?c\b(?=[^>]*\br="{coord}")[^>]*?(?:/>|>.*?</(?:\w+:)?c>)'
    match = re.search(pattern, xml, re.DOTALL)
    if clear:
        if not match:
            return xml
        old_style = re.search(r'\bs="([^"]*)"', match[0])
        cell = f'<c r="{coord}"' + (f' s="{old_style[1]}"' if old_style else '') + '/>'
    elif value is None:
        if match:
            cell = re.sub(r'\s+s="[^"]*"', '', match[0], count=1)
            cell = re.sub(r'(<(?:\w+:)?c)\b', rf'\1 s="{style}"', cell, count=1)
        else:
            cell = f'<c r="{coord}" s="{style}"/>'
    else:
        if style is None and match:
            old_style = re.search(r'\bs="([^"]*)"', match[0])
            style = old_style[1] if old_style else None
        cell = _text_cell(coord, value, style)
    if match:
        return xml[:match.start()] + cell + xml[match.end():]
    row_number = re.search(r'\d+$', coord)[0]
    row = re.search(rf'<(?:\w+:)?row\b(?=[^>]*\br="{row_number}")[^>]*>.*?</(?:\w+:)?row>', xml, re.DOTALL)
    if not row:
        raise WorkbookError('The resident row is missing.')
    # Keep cells in column order, including when an original blank cell was absent.
    column = column_index_from_string(re.match(r'[A-Z]+', coord)[0])
    later = next((m for m in re.finditer(r'<(?:\w+:)?c\b[^>]*\br="([A-Z]+)\d+"', row[0])
                  if column_index_from_string(m[1]) > column), None)
    position = row.start() + (later.start() if later else row[0].rfind('</'))
    return xml[:position] + cell + xml[position:]


def _append_style(styles, tag, node, count):
    ET.register_namespace('', MAIN)
    styles = _append(styles, tag, ET.tostring(node, encoding='unicode'))
    return re.sub(rf'(<{tag}\b[^>]*\bcount=")[^"]*', rf'\g<1>{count}', styles, count=1)


def _red_style(styles, style_id):
    root = ET.fromstring(styles)
    fonts, xfs = root.find(f'{{{MAIN}}}fonts'), root.find(f'{{{MAIN}}}cellXfs')
    xf = deepcopy(xfs[style_id])
    font = deepcopy(fonts[int(xf.get('fontId', '0'))])
    for color in list(font.findall(f'{{{MAIN}}}color')):
        font.remove(color)
    ET.SubElement(font, f'{{{MAIN}}}color', rgb='FFFF0000')
    xf.set('fontId', str(len(fonts)))
    xf.set('applyFont', '1')
    styles = _append_style(styles, 'fonts', font, len(fonts) + 1)
    return _append_style(styles, 'cellXfs', xf, len(xfs) + 1), len(xfs)


def _missed_style(styles, style_id):
    root = ET.fromstring(styles)
    fills, xfs = root.find(f'{{{MAIN}}}fills'), root.find(f'{{{MAIN}}}cellXfs')
    color = 'FFFBE1DF'
    for fill_id, fill in enumerate(fills):
        if fill.find(f'{{{MAIN}}}patternFill[@patternType="solid"]/{{{MAIN}}}fgColor[@rgb="{color}"]') is not None:
            break
    else:
        fill_id = len(fills)
        fill = ET.fromstring(f'<fill><patternFill patternType="solid"><fgColor rgb="{color}"/></patternFill></fill>')
        styles = _append_style(styles, 'fills', fill, fill_id + 1)
    xf = deepcopy(xfs[style_id])
    xf.set('fillId', str(fill_id))
    xf.set('applyFill', '1')
    return _append_style(styles, 'cellXfs', xf, len(xfs) + 1), len(xfs)


def _format_month_range(start, end):
    start_year, start_month = divmod(start, 12)
    end_year, end_month = divmod(end, 12)
    first = MONTH_ABBREVIATIONS[start_month]
    last = f'{MONTH_ABBREVIATIONS[end_month]} {end_year}'
    if start == end:
        return last
    if start_year != end_year:
        first = f'{first} {start_year}'
    return f'{first}–{last}'


def _month_ranges(months):
    ranges = []
    for month in sorted({month_number(value) for value in months}):
        if ranges and month == ranges[-1][1] + 1:
            ranges[-1] = (ranges[-1][0], month)
        else:
            ranges.append((month, month))
    return ', '.join(_format_month_range(start, end) for start, end in ranges)


def _requested_window(period):
    bounds = parse_request_period(period, for_display=True)
    if bounds is not None:
        return month_number(bounds[0]), month_number(bounds[1])


def _requested_timing(row, *, in_sentence=False):
    period = row['request'].get('period')
    period = '' if period is None else str(period)
    label = period if period.strip() else 'Any time in planning year'
    window = None
    if row.get('reason') != 'Period is unclear or outside the planning year':
        window = _requested_window(period)
    if window:
        start, end = window
        label = _format_month_range(start, end)
    if in_sentence:
        label = f'for {label}' if period.strip() else 'at any time in the planning year'

    durations = row.get('requested_durations') or ([row['requested_months']] if row.get('requested_months') else [])
    if not durations or (window and durations == [end - start + 1]):
        return label
    unit = 'month' if durations == [1] else 'months'
    return f"{label} · {' or '.join(map(str, durations))} {unit}"


def _missed_months(option, months):
    if option.get('status') in {'pending', 'met'}:
        return set()
    window = _requested_window(str(option['request'].get('period') or ''))
    selected = months
    if window:
        selected = [m for m in months if window[0] <= month_number(m['month']) <= window[1]] or months
    matched = set(option.get('matched_months', []))
    eligible = {tuple(key) for key in option.get('option_keys', [])}
    requested = normalized_posting_label(option['request'].get('posting_request') or '')
    for month in selected:
        target = month.get('target') or {}
        if month['status'] != 'posting' or not target.get('label'):
            continue
        identity = (target.get('requirement_id'), target.get('institution'), target['label'])
        label = normalized_posting_label(target['label'])
        if identity in eligible or ('option_keys' not in option and requested in {label, f"{label} ({target.get('category')})"}):
            matched.add(month['month'])
    return {month['month'] for month in selected} - matched


def _notes(person):
    result = []
    unmet = False
    missed_requests = []
    for outcome in person.get('requests', []):
        if 'duplicate_of' in outcome or outcome.get('status') == 'met':
            continue
        alternatives = outcome.get('alternatives') or [outcome]
        if any(row.get('status') == 'met' for row in alternatives):
            continue
        status = outcome.get('status')
        if status not in {'partially_met', 'not_met', 'pending'}:
            raise WorkbookError('Invalid request outcome.')
        unmet |= status == 'not_met'
        requested = ' OR '.join(
            f"{row['request'].get('posting_request') or '(unspecified)'} ({_requested_timing(row)})"
            for row in alternatives)
        assigned = '; '.join(f"{row['label']} ({_month_ranges(row['months'])})"
                             for row in outcome.get('assigned', [])) or 'No matching assignment'
        if status == 'partially_met':
            fulfilled, duration = outcome.get('fulfilled_months'), outcome.get('fulfilment_duration')
            if type(fulfilled) is not int or type(duration) is not int or not 0 < fulfilled < duration:
                raise WorkbookError('Invalid partial request credit.')
            period = 'the requested period' if str(outcome['request'].get('period') or '').strip() else 'the planning year'
            progress = f"{fulfilled} of {duration} training months in {period}"
            result.append(f"Request partially met: {requested}\nAssigned: {assigned}\nCredit: {progress}")
            if outcome.get('reason'):
                result[-1] += f"\nReason: {outcome['reason']}"
        else:
            result.append(f"Request {'not met' if status == 'not_met' else 'pending review'}: {requested}\nAssigned: {assigned}\nReason: {outcome.get('reason') or 'Requires staff review.'}")
        if status == 'not_met':
            missed = set().union(*(_missed_months(row, person['months']) for row in alternatives))
            if missed:
                message = ' OR '.join(f"{row['request'].get('posting_request') or '(unspecified)'} {_requested_timing(row, in_sentence=True)}"
                                      for row in alternatives)
                detail = 'Request not met.' if any(row.get('assigned') or row.get('matched_months') for row in alternatives) else 'No matching assignment.'
                missed_requests.append((missed, f'Requested {message}. {detail}'))
    completed = [m['month'] for m in person['months'] if m['status'] == 'requirements_completed']
    if completed:
        result.append(f"Draft projection: requirements completed; unallocated months remain blank ({_month_ranges(completed)}).")
    return '\n\n'.join(result), unmet, missed_requests


def _remove_note_shape(vml, coord):
    row = int(re.search(r'\d+$', coord)[0]) - 1
    col = column_index_from_string(re.match(r'[A-Z]+', coord)[0]) - 1
    def remove_shape(shape):
        return '' if 'ObjectType="Note"' in shape[0] and re.search(rf'<(?:\w+:)?Row>{row}</.*?<(?:\w+:)?Column>{col}</', shape[0], re.S) else shape[0]
    return re.sub(r'<(?:\w+:)?shape\b.*?</(?:\w+:)?shape>', remove_shape, vml, flags=re.S)


def _add_notes(parts, sheet_path, sheet_xml, notes, *, replace=False, remarks=None, hidden=()):
    rel_path = posixpath.join(posixpath.dirname(sheet_path), '_rels', posixpath.basename(sheet_path) + '.rels')
    if not notes and not remarks and not ((replace or hidden) and rel_path in parts):
        return sheet_xml
    rel_xml = parts.get(rel_path, f'<Relationships xmlns="{REL}"></Relationships>')
    relationships = ET.fromstring(rel_xml)
    def existing(kind):
        return next((r for r in relationships if r.get('Type', '').endswith('/' + kind)), None)
    def path(rel):
        return posixpath.normpath(posixpath.join(posixpath.dirname(sheet_path), rel.get('Target').lstrip('/'))) if not rel.get('Target').startswith('/') else rel.get('Target').lstrip('/')
    def add(kind, target):
        nonlocal rel_xml
        used = {r.get('Id') for r in ET.fromstring(rel_xml)}
        rid = next(f'rId{i}' for i in range(1, len(used) + 2) if f'rId{i}' not in used)
        fragment = f'<Relationship Id="{rid}" Type="{DOCREL}/{kind}" Target={quoteattr(posixpath.relpath(target, posixpath.dirname(sheet_path)))}/>'
        rel_xml = _append(rel_xml, 'Relationships', fragment)
        return rid
    for coord, remark in (remarks or {}).items():
        body = notes.get(coord, '')
        if remark:
            body += ('\n\n' if body else '') + REMARK_START + remark + REMARK_END
        notes[coord] = body
    comment_rel, vml_rel = existing('comments'), existing('vmlDrawing')
    threaded_rel = existing('threadedComment')
    if threaded_rel is not None:
        threaded_path = path(threaded_rel)
        threaded = parts[threaded_path]
        if hidden:
            threaded = re.sub(r'<(?:\w+:)?threadedComment\b(?=[^>]*\bref="([^"]+)")[^>]*>.*?</(?:\w+:)?threadedComment>',
                              lambda m: '' if m[1] in hidden else m[0], threaded, flags=re.S)
        for coord, note in notes.items():
            pattern = rf'<(?:\w+:)?threadedComment\b(?=[^>]*\bref="{coord}")[^>]*>.*?</(?:\w+:)?threadedComment>'
            match = re.search(pattern, threaded, re.DOTALL)
            if match:
                replacement = POSTING_REMARK.sub('', match[0]) if coord in (remarks or {}) else match[0]
                if note:
                    prefix = '\n\n' if coord in (remarks or {}) else '\n\nDraft export\n'
                    replacement = _append(replacement, 'text', escape(prefix + note))
                threaded = threaded[:match.start()] + replacement + threaded[match.end():]
        parts[threaded_path] = threaded
    if not notes and comment_rel is None and not replace:
        return sheet_xml
    # New part names avoid collisions with any workbook objects already present.
    def fresh(directory, suffix):
        return next(f'xl/{directory}/draft{i}.{suffix}' for i in range(1, 2002) if f'xl/{directory}/draft{i}.{suffix}' not in parts)
    comment_path = path(comment_rel) if comment_rel is not None else fresh('comments', 'xml')
    vml_path = path(vml_rel) if vml_rel is not None else fresh('drawings', 'vml')
    if replace:
        parts.pop(comment_path, None)
        parts.pop(vml_path, None)
    comments = parts.get(comment_path, f'<comments xmlns="{MAIN}"><authors></authors><commentList></commentList></comments>')
    root = ET.fromstring(comments)
    authors = root.find(f'{{{MAIN}}}authors')
    existing_notes = {c.get('ref'): c for c in root.find(f'{{{MAIN}}}commentList')}
    author_id = next((i for i, author in enumerate(authors) if (author.text or '').strip() == 'PSY Scheduler'), len(authors))
    if author_id == len(authors) and notes.keys() - existing_notes.keys():
        comments = _append(comments, 'authors', f'<author xmlns="{MAIN}">PSY Scheduler</author>')
    vml = parts.get(vml_path, f'<xml xmlns:o="{OFFICE}" xmlns:v="{VML}"><o:shapelayout v:ext="edit">'
                              '<o:idmap v:ext="edit" data="1"/></o:shapelayout></xml>')
    if '_x0000_t202' not in vml:
        vml = _append(vml, 'xml',
                      f'<v:shapetype xmlns:v="{VML}" xmlns:o="{OFFICE}" id="_x0000_t202" coordsize="21600,21600" '
                      'o:spt="202" path="m,l,21600r21600,l21600,xe"><v:stroke joinstyle="miter"/>'
                      '<v:path gradientshapeok="t" o:connecttype="rect"/></v:shapetype>')
    for coord in existing_notes.keys() & hidden:
        vml = _remove_note_shape(vml, coord)
        comments = re.sub(rf'<(?:\w+:)?comment\b(?=[^>]*\bref="{coord}")[^>]*>.*?</(?:\w+:)?comment>', '', comments, flags=re.S)
    shape_id = max([1025, *[int(n) for n in re.findall(r'_x0000_s(\d+)', vml)]])
    for coord, note in notes.items():
        if coord in existing_notes:
            # Retain rich original note runs and append plain text to their text node.
            pattern = rf'<(?:\w+:)?comment\b(?=[^>]*\bref="{coord}")[^>]*>.*?</(?:\w+:)?comment>'
            match = re.search(pattern, comments, re.DOTALL)
            if coord in (remarks or {}):
                comment = existing_notes[coord]
                runs = list(comment.iter(f'{{{MAIN}}}t'))
                original = ''.join(run.text or '' for run in runs)
                previous = POSTING_REMARK.search(original)
                if previous:
                    # Keep unrelated text and formatting when Excel splits the remark across runs.
                    offset = 0
                    for run in runs:
                        value = run.text or ''
                        left = max(0, previous.start() - offset)
                        right = max(0, previous.end() - offset)
                        run.text = value[:left] + value[right:]
                        offset += len(value)
                    body = POSTING_REMARK.sub('', original)
                    if note and note not in body:
                        runs[-1].text += ('\n\n' if body else '') + note
                        body += note
                    replacement = ET.tostring(comment, encoding='unicode')
                    if not body:
                        replacement = ''
                        vml = _remove_note_shape(vml, coord)
                    comments = comments[:match.start()] + replacement + comments[match.end():]
                    continue
            if note and note in ''.join(existing_notes[coord].itertext()):
                continue
            added = escape(chr(10) + chr(10) + note)
            if re.search(r'<(?:\w+:)?r\b', match[0]):
                replacement = _append(match[0], 'text', f'<r><t xml:space="preserve">{added}</t></r>')
            elif re.search(r'<(?:\w+:)?t\b', match[0]):
                replacement = _append(match[0], 't', added)
            else:
                replacement = _append(match[0], 'text', f'<t xml:space="preserve">{added}</t>')
            comments = comments[:match.start()] + replacement + comments[match.end():]
        else:
            comments = _append(comments, 'commentList', f'<comment ref="{coord}" authorId="{author_id}"><text><t xml:space="preserve">{escape(note)}</t></text></comment>')
            shape_id += 1
            row = int(re.search(r'\d+$', coord)[0]) - 1
            col = column_index_from_string(re.match(r'[A-Z]+', coord)[0]) - 1
            vml = _append(vml, 'xml', f'<v:shape xmlns:v="{VML}" xmlns:x="{EXCEL}" id="_x0000_s{shape_id}" type="#_x0000_t202" style="position:absolute;width:360pt;height:160pt;visibility:hidden" fillcolor="#ffffe1"><v:fill color2="#ffffe1"/><v:shadow on="t" color="black" obscured="t"/><v:path/><v:textbox><div style="text-align:left"/></v:textbox><x:ClientData ObjectType="Note"><x:MoveWithCells/><x:SizeWithCells/><x:AutoFill>False</x:AutoFill><x:Row>{row}</x:Row><x:Column>{col}</x:Column></x:ClientData></v:shape>')
    if comment_rel is None:
        add('comments', comment_path)
        parts['[Content_Types].xml'] = _append(parts['[Content_Types].xml'], 'Types', f'<Override PartName="/{comment_path}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"/>')
    if vml_rel is None:
        rid = add('vmlDrawing', vml_path)
    if replace or vml_rel is None:
        if vml_rel is not None:
            rid = vml_rel.get('Id')
        drawing = f'<legacyDrawing xmlns:r="{DOCREL}" r:id="{rid}"/>'
        later = re.search(r'<(?:\w+:)?(?:legacyDrawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b', sheet_xml)
        sheet_xml = sheet_xml[:later.start()] + drawing + sheet_xml[later.start():] if later else _append(sheet_xml, 'worksheet', drawing)
        if not any(e.get('Extension') == 'vml' for e in ET.fromstring(parts['[Content_Types].xml'])):
            parts['[Content_Types].xml'] = _append(parts['[Content_Types].xml'], 'Types', '<Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>')
    parts[comment_path], parts[vml_path], parts[rel_path] = comments, vml, rel_xml
    return sheet_xml


def worksheet_path(book, rels, title):
    rid = next(s.get(f'{{{DOCREL}}}id') for s in book.find(f'{{{MAIN}}}sheets') if s.get('name') == title)
    target = next(r.get('Target') for r in rels if r.get('Id') == rid)
    return target.lstrip('/') if target.startswith('/') else posixpath.normpath('xl/' + target)


def insert_sheet(xml, after_index, title, sheet_id, rid):
    prefix = r'(?:[\w.-]+:)?'
    sheets = re.search(rf'<{prefix}sheets\b[^>]*>(.*?)</{prefix}sheets\s*>', xml, re.DOTALL)
    if sheets is None:
        raise WorkbookError('The workbook sheet list could not be updated.')
    entries = list(re.finditer(rf'<{prefix}sheet(?=[\s/>])[^>]*?(?:/>|>\s*</{prefix}sheet\s*>)', sheets[1]))
    if after_index >= len(entries):
        raise WorkbookError('The latest annual worksheet could not be found in the workbook sheet list.')
    position = sheets.start(1) + entries[after_index].end()
    entry = f'<sheet xmlns="{MAIN}" name={quoteattr(title)} sheetId="{sheet_id}" xmlns:r="{DOCREL}" r:id="{rid}"/>'
    xml = xml[:position] + entry + xml[position:]

    def shift_indexes(match):
        def shift(index):
            value = int(index[2])
            return f'{index[1]}{value + 1}{index[3]}' if value > after_index else index[0]

        fields = 'activeTab|firstSheet' if match['tag'] == 'workbookView' else 'localSheetId'
        return re.sub(rf'(\s(?:{fields})\s*=\s*["\'])(\d+)(["\'])', shift, match[0])

    # Excel stores these references by tab position. The existing sheet IDs and
    # relationship IDs are stable, so their references need no adjustment.
    return re.sub(rf'<{prefix}(?P<tag>workbookView|definedName)(?=[\s/>])[^>]*>', shift_indexes, xml)


def register_worksheet(touched, book, rels, after_index, title, path):
    """Register a new worksheet using the current workbook package XML."""
    book_path, rels_path, types_path = 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', '[Content_Types].xml'
    ids = {rel.get('Id') for rel in rels}
    rid = next(f'rId{i}' for i in range(1, len(ids) + 2) if f'rId{i}' not in ids)
    sheets = book.find(f'{{{MAIN}}}sheets')
    sheet_id = max(int(sheet.get('sheetId')) for sheet in sheets) + 1
    touched[book_path] = insert_sheet(touched[book_path], after_index, title, sheet_id, rid)
    touched[rels_path] = _append(touched[rels_path], 'Relationships',
                                 f'<Relationship Id="{rid}" Type="{DOCREL}/worksheet" Target="/{path}"/>')
    touched[types_path] = _append(touched[types_path], 'Types',
                                 f'<Override PartName="/{path}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>')


def _filter_rows(xml, residents, rows):
    resident_rows = {resident['source']['row'] for resident in residents}
    if not isinstance(rows, list) or any(type(row) is not int or row not in resident_rows for row in rows):
        raise WorkbookError('Filtered rows do not match the uploaded workbook.')
    visible = set(rows)

    def update(match):
        row = int(match[1])
        if row not in resident_rows:
            return match[0]
        tag = re.sub(r"""\s+hidden\s*=\s*["'][^"']*["']""", '', match[0])
        return tag if row in visible else tag[:-1] + ' hidden="1">'

    return re.sub(r"""<(?:\w+:)?row\b[^>]*\sr\s*=\s*["'](\d+)["'][^>]*>""", update, xml)


def _hidden_cells(annual, keys):
    if keys is None or keys == []:
        return set()
    cells = {f"{resident['source']['row']}:{month['month']}": f"{month['source']['column']}{resident['source']['row']}"
             for resident in annual['residents'] for month in annual['months']}
    if not isinstance(keys, list) or any(not isinstance(key, str) or key not in cells for key in keys):
        raise WorkbookError('Filtered months do not match the uploaded worksheet.')
    return {cells[key] for key in keys}


def _remove_merges(xml, merges, count):
    if merges:
        xml = re.sub(r'<(?:\w+:)?mergeCell\b(?=[^>]*\bref="([^"]+)")[^>]*/>',
                     lambda match: '' if match[1] in merges else match[0], xml)
        count -= len(merges)
        xml = re.sub(r'(<(?:\w+:)?mergeCells\b[^>]*\bcount=")[^"]*', rf'\g<1>{count}', xml, count=1)
        if not count:
            xml = re.sub(r'<(?:\w+:)?mergeCells\b[^>]*>\s*</(?:\w+:)?mergeCells>', '', xml)
    return xml


def _clear_hidden_cells(xml, sheet, hidden, unmerged):
    ranges = sheet.merged_cells.ranges
    merges = {str(area) for area in ranges if str(area) not in unmerged
              and all(f'{get_column_letter(col)}{row}' in hidden for row, col in area.cells)}
    xml = _remove_merges(xml, merges, len(ranges) - len(unmerged))
    return re.sub(r'<(?:\w+:)?c\b(?=[^>]*\br="([^"]+)")[^>]*?(?:/>|>.*?</(?:\w+:)?c>)',
                  lambda match: '' if match[1] in hidden else match[0], xml, flags=re.S)


def _correct_cells(xml, sheet, cells, month_columns, unmerged, generated):
    columns = set(month_columns)
    for coord, label in cells.items():
        for merged in sheet.merged_cells.ranges:
            if str(merged) in unmerged or coord not in merged:
                continue
            row = sheet[coord].row
            if merged.min_row != row or merged.max_row != row or any(
                    get_column_letter(column) not in columns for column in range(merged.min_col, merged.max_col + 1)):
                raise WorkbookError("A correction overlaps an unsupported merged range.")
            anchor = sheet.cell(row, merged.min_col)
            for column in range(merged.min_col + 1, merged.max_col + 1):
                inherited = f"{get_column_letter(column)}{row}"
                if inherited not in cells and inherited not in generated and anchor.value is not None:
                    xml = _set_cell(xml, inherited, str(anchor.value), style=anchor.style_id)
            unmerged.add(str(merged))
        if coord not in generated:
            xml = _set_cell(xml, coord, label, clear=label is None)
    return xml


def _recorded_corrections(corrections, annual, catalogue):
    if not corrections:
        return {}
    allowed = {f"{resident['source']['row']}:{month['month']}":
               f"{month['source']['column']}{resident['source']['row']}"
               for resident in annual["residents"] for month in annual["months"]}
    cells = {}
    for key, correction in corrections.items():
        value = correction["value"]
        offering = correction.get("offering")
        option = next((item for item in catalogue if item["source"] == offering and item["label"] == value), None)
        if key not in allowed or value is not None and not isinstance(value, str) or offering and not option:
            raise WorkbookError("Schedule corrections do not match the uploaded workbook.")
        cells[allowed[key]] = value + " (Elective)" if option and option["category"] == "elective" else value
    return cells


def export_workbook(content, target_year, draft, breakdown=None, remarks=None, row_filter=None, corrections=None):
    workbook = parse_workbook(content)
    if target_year != workbook['target_year'] or (draft is None and breakdown is None and remarks is None and not corrections):
        raise WorkbookError('Export requires data for the latest planning year.')
    if draft is not None and (draft.get('status') not in {'optimal', 'feasible', 'edited'} or draft.get('cutoff') != f'{target_year}-06'):
        raise WorkbookError('Export requires a completed draft for the latest planning year.')
    original = load_workbook(BytesIO(content), data_only=False, keep_links=True)
    try:
        sheet = original[workbook['target_sheet']]
        _, columns = header(sheet, {'name', 'mcr no.', 'residency year'})
        residents = {_ref(r['source']): r for r in workbook['residents']}
        months = {m['month']: m['source']['column'] for m in workbook['months']}
        catalogue = posting_catalogue(workbook['postings'])
        corrections = corrections or {}
        if corrections.keys() - {annual["sheet"] for annual in workbook["annual_sheets"]}:
            raise WorkbookError("Schedule corrections refer to a missing worksheet.")
        with ZipFile(BytesIO(content)) as archive:
            # Decode only the parts we patch; preserve binary and unsupported OOXML parts.
            parts = {name: archive.read(name) for name in archive.namelist()}
            book = ET.fromstring(parts['xl/workbook.xml'])
            rels = ET.fromstring(parts['xl/_rels/workbook.xml.rels'])
            sheet_path = worksheet_path(book, rels, sheet.title)
            xml = parts[sheet_path].decode('utf-8')
            styles = parts['xl/styles.xml'].decode('utf-8')
            notes, seen, unmerged, retained = {}, set(), set(), []
            retained_rows, generated_cells, manual_cells = set(), set(), {}
            shaded_styles = {}
            for person in draft['residents'] if draft is not None else []:
                identity = _ref(person['source'])
                if identity not in residents or identity in seen:
                    raise WorkbookError('Draft resident references do not match the uploaded workbook.')
                seen.add(identity)
                resident = residents[identity]
                if any(person.get(k) != resident.get(k) for k in ('name', 'mcr')):
                    raise WorkbookError('Draft resident identity does not match the uploaded workbook.')
                row = identity[1]
                if len(person['months']) != 12 or {m['month'] for m in person['months']} != months.keys():
                    raise WorkbookError('Draft months do not match the uploaded planning year.')
                preserve_row = False
                assignments = {}
                for month in person['months']:
                    coord = f"{months[month['month']]}{row}"
                    if month.get('manual'):
                        if month['status'] not in {'posting', 'loa', 'blank'}:
                            raise WorkbookError('Invalid manual posting status.')
                        manual_cells[coord] = _recorded_corrections({f"{row}:{month['month']}": {
                            "value": month['label'], "offering": (month.get('target') or {}).get('source')
                        }}, {"residents": [resident], "months": workbook["months"]}, catalogue)[coord]
                        continue
                    if person.get('manual_only'):
                        continue  # This row was skipped during generation. Keep untouched workbook cells.
                    if month['status'] not in {'posting', 'loa', 'outside_draft_scope', 'requirements_completed'}:
                        raise WorkbookError('Invalid draft month status.')
                    old = next(m for m in resident['postings'] if m['month'] == month['month'])
                    interrupted_target = month.get('interrupted') if month['status'] == 'loa' else None
                    correction = corrections.get(sheet.title, {}).get(f"{row}:{month['month']}")
                    recorded_leave = correction["value"] == "LOA" if correction is not None else old['status'] == 'loa'
                    if recorded_leave or (month['status'] != 'posting' and not interrupted_target):
                        continue
                    target = interrupted_target or month.get('target') or {}
                    label = target.get('label') if interrupted_target else month.get('label')
                    option = next((o for o in catalogue if o['source'] == target.get('source') and o['category'] == target.get('category')
                                   and o['residency_year'] == target.get('residency_year') and o['label'] == label), None)
                    if option is None:
                        raise WorkbookError('Draft posting references do not match the workbook catalogue.')
                    assignments[coord] = 'LOA' if interrupted_target else label + (' (Elective)' if option['category'] == 'elective' else '')
                    for merged in sheet.merged_cells.ranges:
                        if coord not in merged:
                            continue
                        if (merged.min_row != row or merged.max_row != row
                                or not all(get_column_letter(c) in months.values() for c in range(merged.min_col, merged.max_col + 1))):
                            raise WorkbookError('A generated posting overlaps an unsupported merged range.')
                        if sheet.cell(merged.min_row, merged.min_col).value is not None:
                            preserve_row = True
                if preserve_row:
                    retained_rows.add(row)
                    retained.append(resident.get('name') or resident.get('mcr') or f'Row {row}')
                    continue
                projected = person.get('projected_year')
                if projected is not None:
                    if not isinstance(projected, str) or not re.fullmatch(r'R[1-5](?:,\s*R[1-5])*', projected):
                        raise WorkbookError('Invalid projected residency year.')
                    xml = _set_cell(xml, f"{get_column_letter(columns['residency year'])}{row}", projected)
                inherited_styles = {}
                for coord, label in assignments.items():
                    generated_cells.add(coord)
                    inherited_style = None
                    for merged in sheet.merged_cells.ranges:
                        if coord not in merged:
                            continue
                        anchor = sheet.cell(merged.min_row, merged.min_col)
                        if sheet[coord].style_id == 0:
                            inherited_style = anchor.style_id
                        unmerged.add(str(merged))
                    xml = _set_cell(xml, coord, label, style=inherited_style)
                    if inherited_style is not None:
                        inherited_styles[coord] = inherited_style
                note, unmet, missed_requests = _notes(person)
                shaded = set()
                for missed, message in missed_requests:
                    first = True
                    for month in sorted(missed):
                        coord = f"{months[month]}{row}"
                        if any(coord in merged and str(merged) not in unmerged for merged in sheet.merged_cells.ranges):
                            continue
                        if coord not in shaded:
                            base = inherited_styles.get(coord, sheet[coord].style_id)
                            if base not in shaded_styles:
                                styles, shaded_styles[base] = _missed_style(styles, base)
                            xml = _set_cell(xml, coord, style=shaded_styles[base])
                            shaded.add(coord)
                        if first:
                            notes[coord] = notes[coord] + '\n' + message if coord in notes else message
                            first = False
                coord = f"{get_column_letter(columns['name'])}{row}"
                if note:
                    notes[coord] = note
                if unmet:
                    styles, red = _red_style(styles, sheet[coord].style_id)
                    xml = _set_cell(xml, coord, style=red)
            # The most recent generated placements take precedence when both schedules
            # contain an assignment for a date. Explicit draft corrections take priority.
            current_annual = next(a for a in workbook["annual_sheets"] if a["sheet"] == sheet.title)
            current_cells = _recorded_corrections(corrections.get(sheet.title), current_annual, catalogue)
            xml = _correct_cells(xml, sheet, {**current_cells, **manual_cells}, months.values(), unmerged, generated_cells - manual_cells.keys())
            xml = _remove_merges(xml, unmerged, len(sheet.merged_cells.ranges))
            # The parts dictionary stays bytes except for the handful of XML parts changed here.
            touched = {sheet_path: xml, 'xl/styles.xml': styles}
            for name in ['[Content_Types].xml', *[n for n in parts if n.endswith('.vml') or re.search(r'/comments[^/]*\.xml$', n) or '/comments/' in n or '/threadedComments/' in n]]:
                if name in parts:
                    touched[name] = parts[name].decode('utf-8')
            before = {name: parts[name].decode('utf-8') for name in touched if name in parts}
            filtered_sheet = row_filter['sheet'] if row_filter is not None else None
            breakdown_sheet, breakdown_months = sheet.title, workbook['months']
            if row_filter is not None and not any(s['sheet'] == filtered_sheet for s in workbook['annual_sheets']):
                raise WorkbookError('Filtered worksheet does not match the uploaded workbook.')
            for annual in workbook['annual_sheets']:
                title = annual['sheet']
                old = workbook['remarks'].get(title, {})
                current = remarks.get(title, {}) if remarks is not None else old
                changes = {}
                if old != current:
                    for resident in annual['residents']:
                        row = resident['source']['row']
                        if title == sheet.title and row in retained_rows:
                            continue
                        for month in annual['months']:
                            key = f"{row}:{month['month']}"
                            if old.get(key) != current.get(key):
                                changes[f"{month['source']['column']}{row}"] = current.get(key, '')
                requests = notes if title == sheet.title else {}
                archive_cells = _recorded_corrections(corrections.get(title), annual, catalogue) if title != sheet.title else {}
                if not changes and not requests and not archive_cells and title != filtered_sheet:
                    continue
                path = worksheet_path(book, rels, title)
                worksheet = touched.get(path) or parts[path].decode('utf-8')
                removed = unmerged if title == sheet.title else set()
                if archive_cells:
                    archived_sheet = original[title]
                    worksheet = _correct_cells(worksheet, archived_sheet, archive_cells,
                                               [m["source"]["column"] for m in annual["months"]], removed, set())
                    worksheet = _remove_merges(worksheet, removed, len(archived_sheet.merged_cells.ranges))
                hidden = set()
                if title == filtered_sheet:
                    worksheet = _filter_rows(worksheet, annual['residents'], row_filter['rows'])
                    if row_filter.get('filteredBreakdown'):
                        breakdown_sheet, breakdown_months = title, annual['months']
                    hidden = _hidden_cells(annual, row_filter.get('hidden'))
                    if hidden:
                        worksheet = _clear_hidden_cells(worksheet, original[title], hidden, removed)
                        for coord in hidden:
                            changes.pop(coord, None)
                            requests.pop(coord, None)
                if changes or requests or hidden:
                    relation = posixpath.join(posixpath.dirname(path), '_rels', posixpath.basename(path) + '.rels')
                    if relation in parts:
                        touched[relation] = parts[relation].decode('utf-8')
                    worksheet = _add_notes(touched, path, worksheet, requests, remarks=changes, hidden=hidden)
                touched[path] = worksheet
            if breakdown is not None:
                _add_breakdown(touched, parts, book, rels, original, breakdown_sheet, breakdown_months, breakdown)
            output = BytesIO()
            with ZipFile(output, 'w') as result:
                for info in archive.infolist():
                    value = touched.get(info.filename)
                    result.writestr(info, value.encode('utf-8') if value is not None and value != before.get(info.filename) else parts[info.filename])
                for name in touched.keys() - parts.keys():
                    result.writestr(name, touched[name].encode('utf-8'))
            return output.getvalue(), retained
    finally:
        original.close()

def _add_breakdown(touched, parts, book, rels, original, annual, months, breakdown):
    title = 'Monthly breakdown'
    existing = next((name for name in original.sheetnames if name.lower() == title.lower()), None)
    if existing:
        if not str(original[existing]['A1'].value).startswith('Monthly breakdown    |    '):
            raise WorkbookError('Rename the existing Monthly breakdown worksheet before exporting.')
        path = worksheet_path(book, rels, existing)
    else:
        path = next(f'xl/worksheets/breakdown{i}.xml' for i in range(1, len(parts) + 2)
                    if f'xl/worksheets/breakdown{i}.xml' not in parts)
        for name in ('xl/workbook.xml', 'xl/_rels/workbook.xml.rels'):
            touched[name] = parts[name].decode('utf-8')
        register_worksheet(touched, book, rels, original.sheetnames.index(annual), title, path)

    styles = ET.fromstring(touched['xl/styles.xml'])

    def style_index(tag, fragment):
        collection = styles.find(f'{{{MAIN}}}{tag}')
        node = ET.fromstring(fragment)
        for index, existing in enumerate(collection):
            if ET.tostring(node) == ET.tostring(existing):
                return index
        collection.append(node)
        touched['xl/styles.xml'] = _append_style(touched['xl/styles.xml'], tag, node, len(collection))
        return len(collection) - 1

    def style(bold=False, size=11, color=None, center=False, indent=0):
        font = style_index('fonts', f'<font xmlns="{MAIN}"><name val="Calibri"/>{"<b/>" if bold else ""}<sz val="{size}"/></font>')
        fill = style_index('fills', f'<fill xmlns="{MAIN}"><patternFill patternType="solid"><fgColor rgb="{color}"/></patternFill></fill>') if color else 0
        align = 'center' if center else 'left'
        return style_index('cellXfs', f'<xf xmlns="{MAIN}" fontId="{font}" fillId="{fill}" borderId="0" numFmtId="0" xfId="0" '
                           f'applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="{align}" indent="{indent}"/></xf>')

    rows, merges, notes = [], [], {}

    def heading(label, index):
        number = len(rows) + 1
        rows.append(f'<row r="{number}">{_text_cell(f"A{number}", label, index)}</row>')
        merges.append(f'<mergeCell ref="A{number}:M{number}"/>')

    heading(f'{title}    |    {annual}', style(True, 12))
    rows.append('<row r="2"/>')
    header_style = style(True, color='FFDCE7EF')
    month_style = style(True, color='FFDCE7EF', center=True)
    columns = [(get_column_letter(i), item['month']) for i, item in enumerate(months, 2)]
    labels = ''.join(_text_cell(f'{col}3', MONTH_ABBREVIATIONS[int(month[-2:]) - 1], month_style) for col, month in columns)
    rows.append(f'<row r="3">{_text_cell("A3", "Posting / Institution", header_style)}{labels}</row>')
    total, institution = style(True), style(indent=2)
    total_count, site_count = style(True, center=True), style(center=True)
    warning_total = style(True, color='FFFBE1DF', center=True)
    warning_site = style(color='FFFBE1DF', center=True)
    for year in ('R1', 'R2', 'R3', 'R4', 'R5'):
        heading(year, header_style)
        if not breakdown[year]:
            heading('No monthly assignments', institution)
        for group in breakdown[year]:
            for item in [group, *group['institutions']]:
                number = len(rows) + 1
                if item is group:
                    label_style, count_style, warning_style = total, total_count, warning_total
                    sites = group['institutions']
                else:
                    label_style, count_style, warning_style = institution, site_count, warning_site
                    sites = [item]
                cells = [_text_cell(f'A{number}', item['label'], label_style)]
                for col, month in columns:
                    warnings = [f"{site['label']}: {int(row['assigned'])} assigned, max {int(row['max'])}"
                                for site in sites for row in site['overflows'] if row['month'] == month]
                    index = warning_style if warnings else count_style
                    if warnings:
                        notes[f'{col}{number}'] = '\n'.join(warnings)
                    count = int(item['counts'].get(month, 0))
                    cells.append(f'<c r="{col}{number}" s="{index}"><v>{count}</v></c>')
                rows.append(f'<row r="{number}">{"".join(cells)}</row>')
    touched[path] = (
        f'<worksheet xmlns="{MAIN}"><sheetViews><sheetView workbookViewId="0" showGridLines="1">'
        '<pane xSplit="1" ySplit="3" topLeftCell="B4" activePane="bottomRight" state="frozen"/>'
        '</sheetView></sheetViews><cols><col min="1" max="1" width="35" customWidth="1"/>'
        '<col min="2" max="13" width="9" customWidth="1"/></cols>'
        f'<sheetData>{"".join(rows)}</sheetData><mergeCells count="{len(merges)}">{"".join(merges)}</mergeCells></worksheet>')
    rel = posixpath.join(posixpath.dirname(path), '_rels', posixpath.basename(path) + '.rels')
    if rel in parts:
        touched[rel] = parts[rel].decode()
    touched[path] = _add_notes(touched, path, touched[path], notes, replace=True)
