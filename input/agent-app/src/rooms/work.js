import {spawn} from 'node:child_process';

// Fixed, non-executing compiler frontend. No shell, no model-selected executable,
// path or environment. Candidate code is data on stdin, never imported or run.
export function checkModule(code) {
  if(typeof code!=='string'||!code.trim()||Buffer.byteLength(code)>48000||code.includes('\0'))return Promise.resolve(false);
  return new Promise(resolve=>{
    const proc=spawn(process.execPath,['--input-type=module','--check'],{
      env:process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{},
      windowsHide:true,timeout:6000,stdio:['pipe','ignore','ignore']
    });
    proc.on('error',()=>resolve(false));proc.stdin.on('error',()=>resolve(false));
    proc.on('close',code=>resolve(code===0));proc.stdin.end(code);
  });
}

export async function prepareCandidate(task,ask){
  const read=task.permission==='read';
  const host=/核心|宿主|协议端|平台适配器|内核|源码|重启|重新部署|core\b|protocol\b/i.test(task.title);
  const extension=!host&&/插件|\bMCP\b|plugin/i.test(task.title);
  const type=read||host&&task.permission!=='full'?'分析建议':host?'候选补丁':extension?'JavaScript 模块草案':/技能|skill/i.test(task.title)?'SKILL.md 草稿':'配置修改建议';
  const prompt=`目标产物：${type}。你只生成可供审核的文本，不运行代码，不对外操作，不宣称已执行、部署或读取私有数据。`+
    (type==='SKILL.md 草稿'?'仅输出纯 Markdown 正文，不含元数据、标识符、工具声明、依赖、脚本、凭据或代码围栏。':'')+
    (type==='JavaScript 模块草案'?'仅返回不带围栏的单个 ESM 模块。不要写入账号、令牌或其他凭据。':'没有源文件或运行证据时明确列出假设，不虚构检查结果。')+
    (type==='分析建议'?'只允许诊断说明，不生成可执行代码。':'');
  const body=await ask([{role:'system',content:prompt},{role:'user',content:task.title}]);
  const artifact=body.replace(/^```(?:javascript|js|mjs)?\s*\n([\s\S]*)\n```\s*$/i,'$1').trim();
  const check=type==='JavaScript 模块草案';
  if(check&&!await checkModule(artifact)) throw Error('module syntax check failed');
  return {summary:type+(check?' · 语法检查通过，未运行或安装':' · 未应用'),artifact};
}
