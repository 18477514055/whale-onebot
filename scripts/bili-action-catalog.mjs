import {accountActions} from '../src/platforms/bilibili/account-actions.mjs';
// Build-time inventory; no env, network, browser, or account needed.
console.log(JSON.stringify([...accountActions].map(([name,s])=>({name,write:s.write,...(s.params && {params:s.params}),...(s.peer && {needsPeer:true}),...(s.browser && {needsBrowser:true})})),null,2));
