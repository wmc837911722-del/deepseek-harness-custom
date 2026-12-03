import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {homedir} from 'node:os';
import {resolve,join} from 'node:path';
const pkg = resolve(process.argv[2] ?? join(homedir(),'.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots'));
const {turnNamesBot, departmentHead} = await import(pathToFileURL(join(pkg,'lib/teams.mjs')));
function contact(name,id) {
 const handle='wx-'+createHash('sha256').update(id).digest('hex').slice(0,24);
 return {id,team:'secretariat',handle,name:'董事长助理 · '+name,apps:[{serverName:'secretary',template:'mcp-stdio',enabled:true,config:{args:['/fixture/secretary.py','context',id]}}]};
}
const a=contact('林小舟','person-a'), b=contact('周林','person-b'), lead={id:'lead',lead:true,team:'secretariat',handle:'office-coordinator'};
const fe={id:'fe',team:'dev',handle:'frontend',name:'前端开发工程师'}, dual={id:'du',handle:'foo',name:'Foo 开发'};
const roster=[a,b,lead,fe,dual];
const allowed=(strings,bot,all=roster)=>turnNamesBot(strings,bot,all);
assert.equal(allowed(['看看林小舟，我怎么回复'],a),true,'named bound contact');
assert.equal(allowed(['看看林小舟，我怎么回复'],a,[a,b,{ ...lead, handle:'secretary-coordinator' },fe,dual]),true,'existing office coordinator handle');
assert.equal(allowed(['看看周林的微信'],b),true,'two-character name');
assert.equal(allowed(['看看林小舟和周林的微信'],a),false,'multiple contacts');
assert.equal(allowed(['看看林小舟的微信','还有周林'],a),false,'mixed messages');
assert.equal(allowed(['看看她的微信'],a),false,'pronoun');
assert.equal(allowed(['转述原话：「看看林小舟」'],a),false,'quoted text');
assert.equal(allowed(['看看林小舟琪的消息'],a),false,'longer unbound name');
assert.equal(allowed(['看看林小舟'],a,[...roster,contact('林小舟','different')]),false,'duplicate');
assert.equal(allowed(['看看林小舟'],{...a,apps:[]}),false,'unbound');
assert.equal(allowed(['看看林小舟'],{...a,handle:b.handle}),false,'wrong binding');
assert.equal(allowed(['请前端开发工程师处理'],fe),true,'Chinese role');
assert.equal(allowed(['@frontend 处理'],fe),true,'existing handle');
assert.equal(allowed(['ask Foo for the change'],dual),true,'existing English first word');
assert.equal(allowed(['@'+a.handle+' 看看'],a),true,'single explicit contact handle');
assert.equal(allowed(['@'+a.handle+' 看看周林'],a),false,'contact handle mixed with other bound contact');
const weixin = (prompt) => '<dsh_im_source>{"channel":"weixin","sender":"周林"}</dsh_im_source>\n<dsh_im_source_guidance>source only</dsh_im_source_guidance>\n<dsh_im_reply_to>{"text":"看看周林"}</dsh_im_reply_to>\n' + prompt + '\n<dsh_im_files>周林.txt</dsh_im_files>';
assert.equal(allowed([weixin('看看林小舟，我怎么回复')],a),true,'direct request after Weixin context');
assert.equal(allowed([weixin('看看这个')],b),false,'quoted, metadata and file names cannot select the assistant');
assert.equal(allowed(['> @'+a.handle+' 看看'],a),false,'quoted handle');
assert.equal(allowed(['不要找林小舟，给我一个通用建议就行'],a),false,'negated named dispatch');
assert.equal(allowed(['她昨天说找林小舟，只有她知道'],a),false,'reported speech without quotation marks');
assert.equal(allowed(['我要看林小舟昨天的聊天'],a),true,'direct first-person request');
assert.equal(allowed(['林小舟昨天说找人帮忙'],a),false,'subject of statement is not the audience');
assert.equal(allowed(['她让我找 @'+a.handle+' 要个回复'],a),false,'reported handle');
assert.equal(allowed(['请不要找前端开发工程师'],fe),false,'negated named Chinese role');
// A verified name is a cue for the department head. The dispatcher's address
// never changes to an individual based on these text recognition cases.
assert.equal(departmentHead(roster, a).id, lead.id);
assert.equal(departmentHead(roster, b).id, lead.id);
console.log('Verified contact recognition in context and selection of the department head');
