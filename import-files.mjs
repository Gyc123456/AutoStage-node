import { extname } from 'node:path';
import AdmZip from 'adm-zip';
import { XMLParser } from 'fast-xml-parser';

export const fileLimit = 4 * 1024 * 1024;
const xml = new XMLParser({ removeNSPrefix: true, ignoreAttributes: false, parseTagValue: false });
const array = value => value == null ? [] : [].concat(value);

function openArchive(bytes) {
  const zip = new AdmZip(bytes);
  const entries = zip.getEntries();
  if (entries.length > 1500 || entries.reduce((size, entry) => size + entry.header.size, 0) > 24 * 1024 * 1024) {
    throw new Error('文件解压后的体积过大。');
  }
  return {
    names: entries.map(entry => entry.entryName),
    read(name) {
      const entry = zip.getEntry(name);
      if (!entry) return null;
      const value = entry.getData().toString('utf8');
      if (/<!DOCTYPE|<!ENTITY/i.test(value)) throw new Error('文件包含不支持的 XML 声明。');
      return value;
    }
  };
}

function collectText(value) {
  if (typeof value !== 'object' || !value) return '';
  return Object.entries(value).flatMap(([key, item]) => {
    if (key === 't') return array(item).map(node => typeof node === 'object' ? node['#text'] : node);
    return array(item).map(collectText);
  }).filter(Boolean).join('');
}

function xmindOutline(archive) {
  const modern = archive.read('content.json');
  const outline = [];
  function visit(title, children, parents, depth, legacy) {
    if (depth > 18 || outline.length >= 3000) throw new Error('XMind 节点超出首版导入限制。');
    const path = [...parents, String(title ?? '未命名节点')];
    outline.push(path.join(' / '));
    for (const child of children) {
      const nested = legacy ? array(child.children?.topics).flatMap(group => array(group.topic))
        : array(child.children?.attached);
      visit(child.title, nested, path, depth + 1, legacy);
    }
  }
  if (modern) {
    for (const sheet of array(JSON.parse(modern))) {
      const root = sheet.rootTopic;
      if (root) visit(root.title, array(root.children?.attached), [sheet.title ?? '工作表'], 0, false);
    }
  } else {
    const legacy = archive.read('content.xml');
    if (legacy) for (const sheet of array(xml.parse(legacy)['xmap-content']?.sheet)) {
      const root = sheet.topic;
      if (root) visit(root.title, array(root.children?.topics).flatMap(group => array(group.topic)), [sheet.title ?? '工作表'], 0, true);
    }
  }
  return outline.join('\n');
}

function wordOutline(archive) {
  const content = archive.read('word/document.xml');
  if (!content) return '';
  const parser = new XMLParser({ removeNSPrefix: true, parseTagValue: false, preserveOrder: true, ignoreAttributes: false });
  const lines = [];
  let tableNumber = 0;
  function table(nodes) {
    const number = ++tableNumber;
    const rows = nodes.filter(node => node.tr).map(node => node.tr);
    let headers = [];
    const previous = [];
    rows.forEach((row, rowIndex) => {
      let column = 0;
      const cells = row.filter(node => node.tc).flatMap(node => {
        const properties = node.tc.find(child => child.tcPr)?.tcPr ?? [];
        const span = Math.min(100, Math.max(1, Number(properties.find(child => child.gridSpan)?.[':@']?.['@_val']) || 1));
        const merge = properties.find(child => child.vMerge);
        const text = collectText(node.tc).trim();
        const value = merge && merge[':@']?.['@_val'] !== 'restart' && !text ? previous[column] ?? '' : text;
        const output = Array.from({ length: span }, () => value);
        for (const item of output) previous[column++] = item;
        return output;
      });
      if (rowIndex === 0) {
        headers = cells;
        lines.push(`表格 ${number} | 表头：${cells.map((cell, index) => `第${index + 1}列=${cell || '空白'}`).join(' | ')}`);
      } else {
        // Repeat column names so a batch boundary cannot detach a number from its field.
        lines.push(`表格 ${number} / 行 ${rowIndex} | ${cells.map((cell, index) => `${headers[index] || '第' + (index + 1) + '列'}=${cell || '（空白）'}`).join(' | ')}`);
      }
    });
  }
  function walk(nodes) {
    for (const node of nodes) {
      if (node.tbl) table(node.tbl);
      else if (node.p) {
        const text = collectText(node.p);
        if (text) lines.push('段落 ' + (lines.length + 1) + ' | ' + text);
      } else for (const child of Object.values(node)) {
        if (Array.isArray(child)) walk(child);
      }
    }
  }
  function collectText(nodes) {
    return nodes.map(node => node.t ? node.t.map(item => item['#text'] ?? '').join('')
      : node.tab || node.br ? ' '
      : node.p ? collectText(node.p) + ' '
      : Object.values(node).filter(Array.isArray).map(collectText).join('')).join('');
  }
  walk(parser.parse(content));
  return lines.join('\n');
}

function excelOutline(archive) {
  const shared = archive.read('xl/sharedStrings.xml');
  const strings = shared ? array(xml.parse(shared).sst?.si).map(collectText) : [];
  const lines = [];
  for (const sheet of archive.names.filter(name => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))) {
    for (const row of array(xml.parse(archive.read(sheet)).worksheet?.sheetData?.row)) {
      const cells = array(row.c).flatMap(cell => {
        const value = cell['@_t'] === 's' ? strings[Number(cell.v)]
          : cell['@_t'] === 'inlineStr' ? collectText(cell.is) : cell.v;
        return value == null ? [] : [cell['@_r'] + '=' + value];
      });
      if (cells.length) lines.push(sheet.split('/').at(-1) + ' / 行 ' + row['@_r'] + ' | ' + cells.join(' | '));
    }
  }
  return lines.join('\n');
}

export function importFiles(files) {
  if (!Array.isArray(files) || files.length > 2) throw new Error('一次最多上传两份文件。');
  return files.map(file => {
    if (!file || typeof file.name !== 'string' || typeof file.data !== 'string'
      || !['cases', 'requirements'].includes(file.kind)) throw new Error('文件参数无效。');
    const bytes = Buffer.from(file.data, 'base64');
    if (!bytes.length || bytes.length > fileLimit) throw new Error('单个文件须在 4 MB 以内，且内容不能为空。');
    const name = file.name.split(/[\\/]/).at(-1).slice(0, 180);
    const extension = extname(name).toLowerCase();
    let content;
    if (['.xmind', '.docx', '.xlsx'].includes(extension)) {
      const archive = openArchive(bytes);
      content = { '.xmind': xmindOutline, '.docx': wordOutline, '.xlsx': excelOutline }[extension](archive);
    } else if (['.txt', '.md', '.json', '.csv'].includes(extension)) {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } else {
      throw new Error('请上传 XMind、DOCX、XLSX、TXT、Markdown、JSON 或 CSV 文件。');
    }
    if (!content.trim()) throw new Error('未从 ' + name + ' 提取到文本。');
    return { name, kind: file.kind, content };
  });
}
