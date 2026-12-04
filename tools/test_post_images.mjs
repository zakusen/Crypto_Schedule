import assert from 'node:assert/strict';
import { btcDropRankData, btcDropRankPost, btc7DaysData, btc7DaysPost, isAuto, dueList } from '../public/xpost-lib.js';
const now = Date.UTC(2026, 11, 3, 8), day = Date.UTC(2026, 11, 3);
const rankBars = [[day-2*864e5,0,0,0,100],[day-864e5,0,0,0,90],[day,0,0,0,89]];
const rankData = btcDropRankData(rankBars,81,now);
assert.equal(rankData.day,'2026-12-03'); assert.equal(rankData.previousClose,90); assert.equal(rankData.change,-10); assert.equal(rankData.rank,1); assert.equal(rankData.worst.date,'2026-12-02');
const rank = btcDropRankPost({ ...rankData, rank:34, change:-9.7529, previousClose:58934.83, checkPrice:53187, period:'2017-08-18–2026-12-02', count:3394, worst:{date:'2020-03-12',change:-39.5} },now);
assert.equal(rank.sr,'btcrank'); assert.equal(rank.img.btcrank.rank,34); assert.equal(rank.img.btcrank.change,-9.7529); assert.equal(rank.man,1); assert.equal(isAuto(rank),false);
const autoRank=btcDropRankPost(rank.img.btcrank,now,false); assert.equal(autoRank.man,undefined); assert.equal(isAuto(autoRank),true); assert.ok(dueList([autoRank],[],now).items.some(x=>x.id===autoRank.id));
const n=121, bars=[], start=day-n*864e5;let close=100;
for(let i=0;i<=n;i++){ if(i>0) close*=i%5===0?0.9:1.01; bars.push([start+i*864e5,0,0,0,close]); }
const data=btc7DaysData(bars,day); assert.ok(data); assert.equal(data.rows.length,10); assert.equal(data.rows[0].date,new Date(start+90*864e5).toISOString().slice(0,10)); assert.equal(data.rows[0].day,-10); assert.equal(data.summary.up7+data.summary.down7,10); assert.equal(data.summary.up30+data.summary.down30,10);
const noDrop=bars.map(x=>x.slice()); noDrop[n-1][4]=noDrop[n-2][4]*1.01; assert.equal(btc7DaysData(noDrop,day),null);
const days=btc7DaysPost(data,now); assert.equal(days.sr,'btc7days'); assert.equal(days.img.btc7days.rows.length,10); assert.equal(days.man,1);
const autoDays=btc7DaysPost(data,now,false); assert.equal(isAuto(autoDays),true); assert.ok(dueList([autoDays],[],now).items.some(x=>x.id===autoDays.id));
console.log('daily rank/list data and shared auto/manual post constructors: ok');
