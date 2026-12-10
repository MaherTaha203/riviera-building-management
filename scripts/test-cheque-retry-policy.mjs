import assert from "node:assert/strict";
import {test} from "node:test";
import {reviewChequeRetry as review} from "../artifacts/api-server/src/lib/chequeRetryPolicy.ts";
const originalDueDate="2027-02-20", today="2027-03-20", linkedIncoming=true;
const ev=(attemptNumber,eventType,eventDate,bankAccountId=null,requestKey=attemptNumber+"-"+eventType)=>({attemptNumber,eventType,eventDate,bankAccountId,requestKey,reason:"Synthetic QA",actualBookedCents:eventType==="cleared"?510000:null});
const request=ev(1,"requested","2027-03-18");
const presented=ev(1,"presented","2027-03-18",1);
const clear=ev(1,"cleared","2027-03-19",1);
const returned=ev(1,"returned","2027-03-20",1);
const call=(status,history,event,day=today,linked=linkedIncoming)=>review({status,originalDueDate,history,event,today:day,linkedIncoming:linked});
test("request and re-presentation preserve due date and have no monetary effect",()=>{
 assert.deepEqual(call("bounced",[],request,"2027-03-17"),{duplicate:false,status:"bounced",ledgerEffect:"none",originalDueDate});
 assert.equal(call("bounced",[request],presented).status,"pending");
 assert.equal(call("bounced",[request],presented).ledgerEffect,"none");
});
test("clear, return after clear, and next attempt each retain identity",()=>{
 assert.equal(call("pending",[request,presented],clear).ledgerEffect,"collect");
 assert.equal(call("cleared",[request,presented,clear],returned).ledgerEffect,"reverse");
 assert.equal(call("bounced",[request,presented,clear,returned],ev(2,"requested","2027-03-25")).status,"bounced");
 assert.equal(call("pending",[request,presented],ev(1,"bounced","2027-03-19",1)).ledgerEffect,"none");
});
test("retry requests and result events are idempotent; conflicting retries fail",()=>{
 assert.equal(call("bounced",[request],request).duplicate,true);
 assert.equal(call("cleared",[request,presented,clear],clear).ledgerEffect,"none");
 assert.throws(()=>call("bounced",[request],{...request,eventDate:"2027-03-25"}));
 assert.throws(()=>call("bounced",[request],ev(2,"requested","2027-03-25")));
 assert.throws(()=>call("bounced",[],request,today,false));
});
test("future actual dates, incorrect bank, duplicate collection, missing history are rejected",()=>{
 assert.throws(()=>call("bounced",[request],ev(1,"presented","2027-03-25",1)));
 assert.throws(()=>call("pending",[request,presented],{...clear,bankAccountId:2}));
 assert.throws(()=>call("cleared",[request,presented,clear],{...clear,requestKey:"other"}));
 assert.throws(()=>call("pending",[],clear));
 assert.throws(()=>call("bounced",[],ev(1,"requested","2027-02-30")));
});
test("unsubmitted scheduled attempt can be cancelled without money or reopening",()=>{
 const cancelled=ev(1,"cancelled","2027-03-17");
 assert.equal(call("bounced",[request],cancelled).ledgerEffect,"none");
 assert.equal(call("bounced",[request,cancelled],ev(2,"requested","2027-03-25")).status,"bounced");
});

test("initial physical presentation is allowed only for an unsubmitted pending cheque",()=>{
 assert.equal(call("pending",[],presented).ledgerEffect,"none");
 assert.throws(()=>call("bounced",[],presented));
 assert.throws(()=>call("pending",[],ev(2,"presented","2027-03-18",1)));
});

test("actual amount is mandatory and repeated clear cannot change amount",()=>{
 assert.throws(()=>call("pending",[request,presented],{...clear,actualBookedCents:null}));
 assert.throws(()=>call("cleared",[request,presented,clear],{...clear,actualBookedCents:520000}));
 assert.throws(()=>call("bounced",[],{...request,actualBookedCents:1},"2027-03-17"));
});
