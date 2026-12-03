import assert from 'node:assert/strict';
import { btcDropRankPost, btc7DaysPost, isAuto, dueList } from '../public/xpost-lib.js';
const now=Date.now(), rankData={day:'2026-12-03',rank:34,checkPrice:53187,change:-9.7529,previousClose:58934.83,period:'2017-08-18–2026-12-02',count:3394,worst:{date:'2020-03-12',change:-39.5},records:[]};
const rank=btcDropRankPost(rankData,now); assert.equal(rank.sr,'btcrank');assert.equal(rank.img.btcrank.rank,34);assert.equal(rank.img.btcrank.change,-9.7529);assert.equal(rank.man,1);assert.equal(isAuto(rank),false);
const autoRank=btcDropRankPost(rankData,now,false);assert.equal(autoRank.man,undefined);assert.equal(isAuto(autoRank),true);assert.ok(dueList([autoRank],[],now).items.some(x=>x.id===autoRank.id));
const rows=Array.from({length:10},(_,i)=>({date:`2026-01-${String(i+1).padStart(2,'0')}`,close:100,day:-7,d7:1,d30:-1})),summary={up7:4,down7:6,up30:5,down30:5};
const days=btc7DaysPost({rows,summary},now);assert.equal(days.sr,'btc7days');assert.equal(days.img.btc7days.rows.length,10);assert.equal(days.img.btc7days.summary.down30,5);assert.equal(days.man,1);
const autoDays=btc7DaysPost({rows,summary},now,false);assert.equal(isAuto(autoDays),true);assert.ok(dueList([autoDays],[],now).items.some(x=>x.id===autoDays.id));
console.log('post image payload, manual mode, auto selection and due registration: ok');
