// GitHub Pages용 docs/index.html을 만듭니다: node build.js
const fs=require('fs'),path=require('path');
const src=fs.readFileSync(path.join(__dirname,'Index.html'),'utf8');
const out=src.replace('<base target="_top">','').replace('<script>\n(function(){','<script src="config.js"></script>\n<script>\n(function(){');
if(out===src)throw new Error('삽입 위치를 찾지 못했습니다');
fs.writeFileSync(path.join(__dirname,'docs','index.html'),out);
const cfg=path.join(__dirname,'docs','config.js');
if(!fs.existsSync(cfg))fs.writeFileSync(cfg,"// Apps Script 웹앱 주소(…/exec)를 따옴표 안에 붙여넣고 저장하세요.\nwindow.TMC_CONFIG = {\n  apiUrl: ''\n};\n");
console.log('docs/index.html 생성 완료');
