import AdmZip from 'adm-zip';
import { draftSchema } from './draft.mjs';
import { flattenDraft } from './batching.mjs';

const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const wordNamespace = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
export const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function escapeXml(value) {
  return String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function paragraph(value, style = 'Normal', keepNext = false) {
  const lines = String(value).split(/\r\n|\r|\n/);
  return '<w:p><w:pPr><w:pStyle w:val="' + style + '"/>' + (keepNext ? '<w:keepNext/>' : '')
    + '</w:pPr><w:r>' + lines.map(line => '<w:t xml:space="preserve">' + escapeXml(line) + '</w:t>').join('<w:br/>') + '</w:r></w:p>';
}

// Generate the download on the server, without loading the complete draft in the UI.
// Visible text is also readable by the existing Word importer for edited reuploads.
export function draftDocx(value) {
  const draft = draftSchema.parse(value);
  const cases = flattenDraft(draft);
  const body = [paragraph(draft.root_title, 'Title'), paragraph('中文测试用例文档 · 共 ' + cases.length + ' 条用例'),
    paragraph('按顺序执行每条用例的操作，并核对对应期望。可直接在本文档中修改、补充后上传确认。')];
  for (const [index, item] of cases.entries()) {
    body.push(paragraph('用例 ' + (index + 1) + ' ' + item.title, 'Heading1'),
      paragraph('所属模块：' + item.module + ' / ' + item.category, 'Normal', true),
      paragraph('前置条件：' + (item.precondition.trim() || '未指定额外前置条件'), 'Normal', true));
    if (item.comment?.trim()) body.push(paragraph('用例备注：' + item.comment, 'Normal', true));
    for (const [stepIndex, step] of item.steps.entries()) {
      body.push(paragraph('第' + (stepIndex + 1) + '步：' + step.action, 'Step', true),
        paragraph('期望结果：' + (step.expected.trim() || '未提供明确期望，请核对后填写。')));
      if (step.comment?.trim()) body.push(paragraph('步骤备注：' + step.comment));
    }
  }
  const zip = new AdmZip();
  const add = (name, xml) => zip.addFile(name, Buffer.from(declaration + xml, 'utf8'));
  add('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
    + '<Override PartName="/word/footer.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/></Types>');
  add('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="document" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  add('word/_rels/document.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    + '<Relationship Id="footer" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer.xml"/></Relationships>');
  add('word/styles.xml', '<w:styles xmlns:w="' + wordNamespace + '">'
    + '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei"/>'
    + '<w:color w:val="000000"/><w:sz w:val="22"/><w:lang w:val="zh-CN"/></w:rPr></w:rPrDefault>'
    + '<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/><w:widowControl/></w:pPr></w:pPrDefault></w:docDefaults>'
    + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>'
    + '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:after="240"/></w:pPr><w:rPr><w:b/><w:sz w:val="40"/></w:rPr></w:style>'
    + '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="160"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>'
    + '<w:style w:type="paragraph" w:styleId="Step"><w:name w:val="Step"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="100" w:after="60"/></w:pPr><w:rPr><w:b/></w:rPr></w:style></w:styles>');
  add('word/footer.xml', '<w:ftr xmlns:w="' + wordNamespace + '"><w:p><w:pPr><w:jc w:val="right"/></w:pPr>'
    + '<w:fldSimple w:instr="PAGE"><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p></w:ftr>');
  add('word/document.xml', '<w:document xmlns:w="' + wordNamespace + '" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>'
    + body.join('') + '<w:sectPr><w:footerReference w:type="default" r:id="footer"/><w:pgSz w:w="12240" w:h="15840"/>'
    + '<w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080" w:header="360" w:footer="480" w:gutter="0"/></w:sectPr></w:body></w:document>');
  return zip.toBuffer();
}
