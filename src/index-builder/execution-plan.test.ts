import assert from "node:assert/strict";
import {mkdtemp,mkdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import test from "node:test";
import {openIndexDb,close,forgetPrepared,type IndexDatabase} from "../java-index/sql/driver.js";
import {assertIndexInvariants} from "../java-index/sql/index-invariants.js";
import {ensureSchema} from "../java-index/sql/schema.js";
import {logicalDigest,exportLogical,diffLogical} from "../java-index/sql/logical-export.js";
import {runSqlColdBuild} from "./cold-build.js";
import {applyBuilderJob} from "./incremental.js";
import {changedExportIds} from "./incremental-dependencies.js";
import {clearIndexData} from "./progress.js";
import {readBundle} from "../java-index/sql/rows.js";

test("delta-body-edit-is-local-and-df-equals-full", async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-"));const db=openIndexDb(":memory:"),full=openIndexDb(":memory:");ensureSchema(db);ensureSchema(full);
 try {
  await mkdir(path.join(repo,"src/main/java"),{recursive:true});
  await writeFile(path.join(repo,"src/main/java/A.java"),"class A { Peer value(Peer p) { return p; } }");
  await writeFile(path.join(repo,"src/main/java/B.java"),"class B { Peer call(A a, Peer p) { return a.value(p); } }");
  await writeFile(path.join(repo,"src/main/java/Peer.java"),"class Peer {}");
  await runSqlColdBuild({repoRoot:repo,db});
  await writeFile(path.join(repo,"src/main/java/A.java"),"class A { Peer value(Peer p) { return new Peer(); } }");
  const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:["src/main/java/A.java"]}});
  assert.equal(result.ok,true,result.error);assert.equal(result.stages?.mode,"delta");assert.equal(result.stages?.parse.files,1);assert.equal(result.stages?.graphSearch.files,1);
  assert.deepEqual([result.stages?.graphSearch.graphFiles,result.stages?.graphSearch.documentFiles],[1,1]);
  await runSqlColdBuild({repoRoot:repo,db:full});
  assert.equal(logicalDigest(db).digest,logicalDigest(full).digest);
 }finally{close(db);close(full);await rm(repo,{recursive:true,force:true});}
});
test("delta-comment-with-nested-types-keeps-dependent-closure-local",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-nested-"));const db=openIndexDb(":memory:"),full=openIndexDb(":memory:");ensureSchema(db);ensureSchema(full);
 const source="package demo; class A { void first() {} class Nested { void nested() {} } void last() {} }";
 try{
 await mkdir(path.join(repo,"src/main/java"),{recursive:true});await writeFile(path.join(repo,"src/main/java/A.java"),source);await writeFile(path.join(repo,"src/main/java/B.java"),"package demo; class B { void call(A a) { a.first(); } }");
 await runSqlColdBuild({repoRoot:repo,db});await writeFile(path.join(repo,"src/main/java/A.java"),source+"\n// comment only\n");
 const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:["src/main/java/A.java"]}});
 assert.equal(result.ok,true,result.error);assert.equal(result.stages?.resolve.files,1);assert.equal(result.stages?.graphSearch.files,1);
 await runSqlColdBuild({repoRoot:repo,db:full});assert.equal(logicalDigest(db).digest,logicalDigest(full).digest);
 }finally{close(db);close(full);await rm(repo,{recursive:true,force:true});}
});
test("delta-multiline-annotation-position-keeps-dependent-closure-local", async () => {
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-annotation-lines-"));const db=openIndexDb(":memory:"),full=openIndexDb(":memory:");ensureSchema(db);ensureSchema(full);
 try {
  await mkdir(path.join(repo,"src/main/java"),{recursive:true});
  const api="package demo; class Api { @Deprecated\n(since = \"1\") public int value() { return 1; } }";
  await writeFile(path.join(repo,"src/main/java/Api.java"),api);
  await writeFile(path.join(repo,"src/main/java/Use.java"),"package demo; class Use { int call(Api a) { return a.value(); } }");
  await runSqlColdBuild({repoRoot:repo,db});
  assert.equal(readBundle(db,"src/main/java/Api.java")?.methods[0]?.annotations[0]?.argumentsStartLine,2);
  await writeFile(path.join(repo,"src/main/java/Api.java"),"// 中文\n"+api);
  const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:["src/main/java/Api.java"]}});
  assert.equal(result.ok,true,result.error);
  assert.equal(result.stages?.mode,"delta");
  assert.equal(readBundle(db,"src/main/java/Api.java")?.methods[0]?.annotations[0]?.argumentsStartLine,3);
  await runSqlColdBuild({repoRoot:repo,db:full});
  assert.equal(logicalDigest(db).digest,logicalDigest(full).digest);
  assert.deepEqual(result.stages?.resolve.closure,{changed:1});
 }finally{close(db);close(full);await rm(repo,{recursive:true,force:true});}
});
test("377 position-only inputs stay below the 800-file closure limit despite 424 callers", async () => {
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-large-position-"));const db=openIndexDb(":memory:"),full=openIndexDb(":memory:");ensureSchema(db);ensureSchema(full);
 const java=(name:string)=>`src/main/java/${name}.java`;
 const write=(name:string,source:string)=>writeFile(path.join(repo,java(name)),source);
 try {
  await mkdir(path.join(repo,"src/main/java"),{recursive:true});
  const api="package demo; class Api { @Deprecated\n(since = \"1\") public int value() { return 1; } }";
  const others=Array.from({length:376},(_,i)=>`Other${i}`);
  const callers=Array.from({length:424},(_,i)=>`Use${i}`);
  for(const name of others) await write(name,`package demo; class ${name} {}`);
  for(const name of callers) await write(name,`package demo; class ${name} { long call(Api a) { return a.value(); } }`);
  await write("Api",api);
  await runSqlColdBuild({repoRoot:repo,db});
  for(const name of others) await write(name,`// 中文\npackage demo; class ${name} {}`);
  await write("Api","// 中文\n"+api);
  const changed=[java("Api"),...others.map(java)];
  const result=await applyBuilderJob({repoRoot:repo,db,escalation:"report",job:{kind:"refresh",changed}});
  assert.equal(result.ok,true,result.error);
  assert.equal(result.stages?.mode,"delta");
  assert.deepEqual(result.stages?.resolve.closure,{changed:377});
  await runSqlColdBuild({repoRoot:repo,db:full});
  assert.equal(logicalDigest(db).digest,logicalDigest(full).digest);
  // An actual signature change must still include its 424 callers and reject the over-limit batch.
  await write("Api",api.replace("int value","long value"));
  for(const name of others) await write(name,`package demo; class ${name} {}`);
  const rejected=await applyBuilderJob({repoRoot:repo,db,escalation:"report",job:{kind:"refresh",changed}});
  assert.equal(rejected.ok,false);
  assert.match(rejected.escalation ?? "",/dependency closure 801 > 800 files/);
  assert.equal(logicalDigest(db).digest,logicalDigest(full).digest);
 }finally{close(db);close(full);await rm(repo,{recursive:true,force:true});}
});
test("delta-preserves-valid-files-while-repairing-recorded-gap",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-gap-"));const db=openIndexDb(":memory:");ensureSchema(db);
 try{
 await mkdir(path.join(repo,"src/main/java"),{recursive:true});await writeFile(path.join(repo,"src/main/java/A.java"),"class A {}");await writeFile(path.join(repo,"src/main/java/Bad.java"),"@#$ !!!");
 await runSqlColdBuild({repoRoot:repo,db});await writeFile(path.join(repo,"src/main/java/Bad.java"),"class Bad {}");
 const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"reconcile"}});assert.equal(result.ok,true,result.error);assert.equal(result.stages?.mode,"delta");assert.equal(result.stages?.parse.files,1);
 }finally{close(db);await rm(repo,{recursive:true,force:true});}
});

test("interrupted-committed-phase-cannot-be-reused-as-delta-base",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-interrupt-"));const db=openIndexDb(":memory:"),oracle=openIndexDb(":memory:");ensureSchema(db);ensureSchema(oracle);
 try{await mkdir(path.join(repo,"src/main/java"),{recursive:true});await writeFile(path.join(repo,"src/main/java/A.java"),"class A {}");await runSqlColdBuild({repoRoot:repo,db});
 await writeFile(path.join(repo,"src/main/java/A.java"),"class A { void newer() {} }");
 const failed=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:["src/main/java/A.java"]},staged:true,onStage:async name=>{if(name==="parse-declare") throw new Error("injected phase failure");}});
 assert.equal(failed.ok,false);assert.equal(failed.censusComplete,false);
 const next=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[]}});assert.equal(next.ok,true,next.error);assert.equal(next.stages?.mode,"full");
 await runSqlColdBuild({repoRoot:repo,db:oracle});assert.equal(logicalDigest(db).digest,logicalDigest(oracle).digest);
 }finally{close(db);close(oracle);await rm(repo,{recursive:true,force:true});}
});
test("declaration-closure-rename-delete-and-xml-deltas-equal-full",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-closure-"));const db=openIndexDb(":memory:");ensureSchema(db);
 const java="src/main/java/";const resource="app/src/main/resources/Mapper.xml";
 const write=async(p:string,text:string)=>{await mkdir(path.dirname(path.join(repo,p)),{recursive:true});await writeFile(path.join(repo,p),text);};
 const compare=async()=>{assertIndexInvariants(db);const oracle=openIndexDb(":memory:");ensureSchema(oracle);try{await runSqlColdBuild({repoRoot:repo,db:oracle});assertIndexInvariants(oracle);assert.equal(logicalDigest(db).digest,logicalDigest(oracle).digest,JSON.stringify(diffLogical(exportLogical(db),exportLogical(oracle))));}finally{close(oracle);}};
 try{
 await write(`base/${java}Base.java`,"package demo; public class Base { public int value() { return 1; } }");
 await write(`sub/${java}Child.java`,"package demo; public class Child extends Base {}");
 await write(`app/${java}Use.java`,"package demo; class Use { int call(Child c) { return c.value(); } }");
 await write(`app/${java}Mapper.java`,"package demo; interface Mapper { int find(); }");
 await write(resource,'<mapper namespace="demo.Mapper"><select id="find">select 1</select></mapper>');
 await runSqlColdBuild({repoRoot:repo,db});
 await write(`base/${java}Base.java`,"package demo; public class Base { public int renamed() { return 1; } }");
 await write(`app/${java}NewCaller.java`,"package demo; class NewCaller { int call(Child c) { return c.renamed(); } }");
 let result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[`base/${java}Base.java`,`app/${java}NewCaller.java`]}});assert.equal(result.ok,true,result.error);assert.ok(result.stages!.resolve.files>=3);await compare();
 await write(resource,'<mapper namespace="demo.Mapper"><select id="find">select 2</select></mapper>');
 result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"resources",changed:[resource]}});assert.equal(result.ok,true,result.error);assert.equal(result.stages?.parse.xmlFiles,1);assert.ok(result.stages!.sql.elapsedMs>0);await compare();
 await rm(path.join(repo,resource));result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"resources",deleted:[resource]}});assert.equal(result.ok,true,result.error);await compare();
 await write(resource,'<mapper namespace="demo.Mapper"><select id="find">select 3</select></mapper>');
 result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"resources",changed:[resource]}});assert.equal(result.ok,true,result.error);await compare();
 // The mapper stops binding the XML: rows its binding derived must go with it.
 await write(`app/${java}Mapper.java`,"package other; interface Mapper { int find(); }");
 result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[`app/${java}Mapper.java`]}});assert.equal(result.ok,true,result.error);await compare();
 await write(`app/${java}Mapper.java`,"package demo; interface Mapper { int find(); }");
 result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[`app/${java}Mapper.java`]}});assert.equal(result.ok,true,result.error);await compare();
 // A second caller of the same virtual target, then the first caller's removal.
 await write(`app/${java}Second.java`,"package demo; class Second { int call(Child c) { return c.renamed(); } }");
 result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[`app/${java}Second.java`]}});assert.equal(result.ok,true,result.error);await compare();
 await rm(path.join(repo,`app/${java}NewCaller.java`));
 result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",deleted:[`app/${java}NewCaller.java`]}});assert.equal(result.ok,true,result.error);await compare();
 await write(`base/${java}Renamed.java`,"package demo; public class Renamed {}");await rm(path.join(repo,`base/${java}Base.java`));
 result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[`base/${java}Renamed.java`],deleted:[`base/${java}Base.java`]}});assert.equal(result.ok,true,result.error);await compare();
 await write(`base/${java}Renamed.java`,"@#$ !!!");await write(`app/${java}StillGood.java`,"package demo; class StillGood {}");
 result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[`base/${java}Renamed.java`,`app/${java}StillGood.java`]}});assert.equal(result.ok,true,result.error);assert.ok(result.census?.some(f=>f.state==="failed"));await compare();
 }finally{close(db);await rm(repo,{recursive:true,force:true});}
});

test("legacy-live-reader-never-observes-mixed-phase-facts-and-search",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-reader-"));const file=path.join(repo,"facts.sqlite");const db=openIndexDb(file);ensureSchema(db);
 try{await mkdir(path.join(repo,"src/main/java"),{recursive:true});await writeFile(path.join(repo,"src/main/java/A.java"),"package demo; class A { void oldMethod() {} }");await runSqlColdBuild({repoRoot:repo,db});
 const {readBundle}=await import("../java-index/sql/rows.js");const {SqlEntitySearch}=await import("../java-index/sql/entity-search.js");
 const original=readBundle(db,"src/main/java/A.java")!.file.contentHash;let observed=0;
 await writeFile(path.join(repo,"src/main/java/A.java"),"package demo; class A { void newMethod() {} }");
 const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:["src/main/java/A.java"]},onStage:async()=>{
 const reader=openIndexDb(file,{readOnly:true});try{observed++;assert.equal(readBundle(reader,"src/main/java/A.java")!.file.contentHash,original);assert.equal(new SqlEntitySearch(reader).searchDetailed("demo.A#newMethod",10,"exact").hits.length,0);}finally{close(reader);}}});
 assert.equal(result.ok,true,result.error);assert.ok(observed>=3);
 const reader=openIndexDb(file,{readOnly:true});try{assert.notEqual(readBundle(reader,"src/main/java/A.java")!.file.contentHash,original);assert.equal(new SqlEntitySearch(reader).searchDetailed("demo.A#newMethod",10,"exact").hits.length,1);}finally{close(reader);}
 }finally{close(db);await rm(repo,{recursive:true,force:true});}
});
test("missing-row-census-gap-forces-full-instead-of-false-complete",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-gap-row-"));const db=openIndexDb(":memory:");ensureSchema(db);
 try{await mkdir(path.join(repo,"src/main/java"),{recursive:true});await writeFile(path.join(repo,"src/main/java/A.java"),"class A {}");await writeFile(path.join(repo,"src/main/java/B.java"),"class B {}");await runSqlColdBuild({repoRoot:repo,db});
 // A recorded full census of two files with only one indexed row models a
 // nonfatal parser failure whose file row could not be emitted.
 db.prepare("DELETE FROM file WHERE path=?").run("src/main/java/B.java");
 const {writeMeta,readSourceRootCounts}=await import("./progress.js");
 const counts=readSourceRootCounts(db);counts["src/main/java"].indexedFiles=1;writeMeta(db,"sourceRootCounts",JSON.stringify(counts));writeMeta(db,"buildState","DEGRADED");
 const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:["src/main/java/A.java"]}});
 assert.equal(result.ok,true,result.error);assert.equal(result.stages?.mode,"full");assert.equal(result.files,2);
 assert.equal(readSourceRootCounts(db)["src/main/java"].discoveredFiles,2);
 }finally{close(db);await rm(repo,{recursive:true,force:true});}
});

type Write={table:string;changes:number};
/** Records the rows each statement changed, per target table. Cached statements are dropped so every write is seen. */
function recordWrites(db:IndexDatabase):Write[] {
 const writes:Write[]=[];const prepare=db.prepare.bind(db);
 db.prepare=((sql:string)=>{
  const statement=prepare(sql);const target=/^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM)\s+(\w+)/i.exec(sql)?.[1];
  if(target){const run=statement.run.bind(statement);Object.defineProperty(statement,"run",{value:(...args:unknown[])=>{const result=Reflect.apply(run,statement,args) as {changes:number|bigint};writes.push({table:target,changes:Number(result.changes)});return result;}});}
  return statement;
 }) as typeof db.prepare;
 forgetPrepared(db);
 return writes;
}
function changed(writes:readonly Write[]):Record<string,number> {
 const out:Record<string,number>={};for(const write of writes) if(write.changes>0) out[write.table]=(out[write.table]??0)+write.changes;return out;
}

test("a line-shift-only delta rewrites no graph row, entity, posting or type-name row",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-shift-"));const db=openIndexDb(":memory:");ensureSchema(db);
 const a="package demo; /** Pays. */ class A { int pay(B b) { return b.total(); } }";
 try{
 await mkdir(path.join(repo,"src/main/java"),{recursive:true});await writeFile(path.join(repo,"src/main/java/A.java"),a);
 await writeFile(path.join(repo,"src/main/java/B.java"),"package demo; class B { int total() { return 1; } }");
 await runSqlColdBuild({repoRoot:repo,db});
 await writeFile(path.join(repo,"src/main/java/A.java"),`\n\n${a}`);
 const writes=recordWrites(db);
 const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:["src/main/java/A.java"]}});assert.equal(result.ok,true,result.error);
 const tables=changed(writes);
 for(const table of ["kg_node","kg_node_owner","kg_edge","kg_edge_owner","entity","entity_token","entity_df","search_doc_token","search_doc_df","type_ref_name","fact_marker","receiver_call","mybatis_type_ref"]) assert.equal(tables[table],undefined,`${table}: ${JSON.stringify(tables)}`);
 assert.ok(tables.file && tables.search_doc,"the moved ranges are still written");
 assertIndexInvariants(db);
 const full=openIndexDb(":memory:");ensureSchema(full);try{await runSqlColdBuild({repoRoot:repo,db:full});assert.equal(logicalDigest(db).digest,logicalDigest(full).digest);}finally{close(full);}
 }finally{close(db);await rm(repo,{recursive:true,force:true});}
});

test("xml-only-type-users-and-transitive-subtypes-deltas-equal-full",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-dependents-"));const db=openIndexDb(":memory:");ensureSchema(db);
 const java="src/main/java/demo/";const resource="src/main/resources/Mapper.xml";
 const write=async(p:string,text:string)=>{await mkdir(path.dirname(path.join(repo,p)),{recursive:true});await writeFile(path.join(repo,p),text);};
 const compare=async()=>{assertIndexInvariants(db);const oracle=openIndexDb(":memory:");ensureSchema(oracle);try{await runSqlColdBuild({repoRoot:repo,db:oracle});assertIndexInvariants(oracle);assert.equal(logicalDigest(db).digest,logicalDigest(oracle).digest,JSON.stringify(diffLogical(exportLogical(db),exportLogical(oracle))));}finally{close(oracle);}};
 const delta=async(job:{changed?:string[];deleted?:string[]})=>{const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",...job}});assert.equal(result.ok,true,result.error);assert.equal(result.stages?.mode,"delta",result.stages?.reason);await compare();};
 try{
 // The mapper's Java never names Dto: only its XML resultType does.
 await write(`${java}Mapper.java`,"package demo; interface Mapper { Object find(); }");
 await write(`${java}Dto.java`,"package demo; public class Dto {}");
 await write(resource,'<mapper namespace="demo.Mapper"><select id="find" resultType="demo.Dto">select 1</select></mapper>');
 // A three-level chain: D and C reach A only through B.
 await write(`${java}A.java`,"package demo; public class A { }");
 await write(`${java}B.java`,"package demo; public class B extends A { }");
 await write(`${java}C.java`,"package demo; public class C extends B { public int value() { return 3; } }");
 await write(`${java}D.java`,"package demo; public class D extends B { int run() { return value(); } }");
 await write(`${java}Use.java`,"package demo; class Use { int call(A a) { return a.value(); } }");
 // A second source root from the start: moving Dto into it keeps the layout (a new root is a build-input change).
 await write(`model/${java}Model.java`,"package demo; class Model {}");
 await runSqlColdBuild({repoRoot:repo,db});
 // A gains the method: D's unqualified call, the base-typed receiver in Use and C's override all bind to it.
 await write(`${java}A.java`,"package demo; public class A { public int value() { return 1; } }");
 await delta({changed:[`${java}A.java`]});
 const bound=db.prepare(`SELECT count(*) AS n FROM kg_edge e JOIN sym f ON f.id=e.from_sym JOIN sym t ON t.id=e.to_sym
   WHERE f.text LIKE ? AND t.text LIKE ?`).get(`${java}D.java#demo.D#run#%`,`${java}A.java#demo.A#value#%`) as {n:number};
 assert.equal(Number(bound.n),1,"D's unqualified call binds through B to the method A gained");
 await write(`${java}A.java`,"package demo; public class A { }");
 await delta({changed:[`${java}A.java`]});
 // Dto moves to the other source root with the same FQN, then gains a duplicate.
 await write(`model/${java}Dto.java`,"package demo; public class Dto {}");await rm(path.join(repo,`${java}Dto.java`));
 await delta({changed:[`model/${java}Dto.java`],deleted:[`${java}Dto.java`]});
 await write(`${java}Dto.java`,"package demo; public class Dto { int id; }");
 await delta({changed:[`${java}Dto.java`]});
 await rm(path.join(repo,`model/${java}Dto.java`));
 await delta({deleted:[`model/${java}Dto.java`]});
 }finally{close(db);await rm(repo,{recursive:true,force:true});}
});

test("an empty resources job publishes its generation as an empty refresh does",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-empty-job-"));const db=openIndexDb(":memory:");ensureSchema(db);
 try{
 await mkdir(path.join(repo,"src/main/java"),{recursive:true});await writeFile(path.join(repo,"src/main/java/A.java"),"class A {}");
 await runSqlColdBuild({repoRoot:repo,db});
 for(const [kind,generation] of [["refresh",2],["resources",3]] as const){
  const result=await applyBuilderJob({repoRoot:repo,db,job:{kind,changed:[],generation}});
  assert.equal(result.ok,true,result.error);assert.equal(result.indexedGeneration,generation,kind);
 }
 }finally{close(db);await rm(repo,{recursive:true,force:true});}
});

test("framework edges to a local type name the type's graph node",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-local-type-"));const db=openIndexDb(":memory:");ensureSchema(db);
 try{
 await mkdir(path.join(repo,"src/main/java/demo"),{recursive:true});
 // Local types have no FQN; Svc's only constructor injects the local Dep.
 await writeFile(path.join(repo,"src/main/java/demo/Outer.java"),"package demo; class Outer { void run() { class Dep {} class Svc { Svc(Dep dep) {} } } }");
 await runSqlColdBuild({repoRoot:repo,db});
 assertIndexInvariants(db);
 const injected=db.prepare(`SELECT count(*) AS n FROM kg_edge e JOIN sym k ON k.id=e.kind_sym JOIN kg_node n ON n.sym=e.to_sym
   WHERE k.text='SPRING_INJECTS' AND n.simple_name='Dep'`).get() as {n:number};
 assert.equal(Number(injected.n),1);
 }finally{close(db);await rm(repo,{recursive:true,force:true});}
});

test("dispatch dependents are the callers of the changed methods' names, not every user of the parent type",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-dispatch-"));const db=openIndexDb(":memory:");ensureSchema(db);
 const java=(name:string)=>`src/main/java/demo/${name}.java`;
 const write=async(name:string,text:string)=>{await mkdir(path.dirname(path.join(repo,java(name))),{recursive:true});await writeFile(path.join(repo,java(name)),text);};
 const compare=async()=>{assertIndexInvariants(db);const oracle=openIndexDb(":memory:");ensureSchema(oracle);try{await runSqlColdBuild({repoRoot:repo,db:oracle});assert.equal(logicalDigest(db).digest,logicalDigest(oracle).digest,JSON.stringify(diffLogical(exportLogical(db),exportLogical(oracle))));}finally{close(oracle);}};
 const delta=async(name:string)=>{const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[java(name)]}});assert.equal(result.ok,true,result.error);assert.equal(result.stages?.mode,"delta",result.stages?.reason);await compare();return result.stages!;};
 try{
 await write("Gen","package demo; public interface Gen { long next(); void reset(); }");
 await write("Impl","package demo; public class Impl implements Gen { public long next() { return 1; } public void reset() {} }");
 // Twelve callers of next(), and holders whose `gen` variables share the type's name up to case.
 for(let index=0;index<12;index+=1) await write(`Use${index}`,`package demo; class Use${index} { long f(Gen g) { return g.next(); } }`);
 await write("Resetter","package demo; class Resetter { void f(Gen g) { g.reset(); } }");
 await write("Holder","package demo; class Holder { void f(Object gen) { gen.toString(); } }");
 await runSqlColdBuild({repoRoot:repo,db});
 // Impl's export shape changes, but neither next() nor reset() does: no caller is re-graphed.
 await write("Impl","package demo; public class Impl implements Gen { public long next() { return 1; } public void reset() {} void extra() {} }");
 let stages=await delta("Impl");
 assert.equal(stages.graphSearch.files,1,JSON.stringify(stages.resolve));
 assert.deepEqual([stages.resolve.edgeFiles,stages.graphSearch.documentFiles],[1,1]);
 assert.equal(stages.graphSearch.graphFiles,1);
 // reset() stops overriding (arity): only reset()'s caller loses its DISPATCHES_TO edge.
 await write("Impl","package demo; public class Impl implements Gen { public long next() { return 1; } public void reset(int depth) {} void extra() {} }");
 stages=await delta("Impl");
 assert.equal(stages.graphSearch.files,2,JSON.stringify(stages.resolve));
 // Resetter re-graphs only: its facts and static edges read nothing that moved.
 assert.deepEqual([stages.resolve.edgeFiles,stages.graphSearch.documentFiles],[1,1]);
 assert.equal(stages.graphSearch.graphFiles,2);
 }finally{close(db);await rm(repo,{recursive:true,force:true});}
});

test("a declared name re-resolves the files it can bind in, not every file spelling it",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-names-"));const db=openIndexDb(":memory:");ensureSchema(db);
 const java=(name:string)=>`src/main/java/${name}.java`;
 const write=async(name:string,text:string)=>{await mkdir(path.dirname(path.join(repo,java(name))),{recursive:true});await writeFile(path.join(repo,java(name)),text);};
 const compare=async()=>{assertIndexInvariants(db);const oracle=openIndexDb(":memory:");ensureSchema(oracle);try{await runSqlColdBuild({repoRoot:repo,db:oracle});assert.equal(logicalDigest(db).digest,logicalDigest(oracle).digest,JSON.stringify(diffLogical(exportLogical(db),exportLogical(oracle))));}finally{close(oracle);}};
 const delta=async(job:{changed?:string[];deleted?:string[]})=>{const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",...job}});assert.equal(result.ok,true,result.error);assert.equal(result.stages?.mode,"delta",result.stages?.reason);await compare();return {...result.stages!.resolve,documentFiles:result.stages!.graphSearch.documentFiles};};
 try{
 await write("p1/Dup","package p1; public class Dup {}");
 await write("q/UseWild","package q; import p1.*; class UseWild { Dup d; }");
 await write("q/UseQualified","package q; class UseQualified { p1.Dup d; }");
 // Binds its own nested Dup first: no declaration elsewhere can change that.
 await write("r/Other","package r; class Other { static class Dup {} Dup d; }");
 // No import: the repo-wide fallback leaves Dup AMBIGUOUS here, and `new Dup()` binds from text.
 await write("s/Loose","package s; class Loose { Dup d; }");
 await write("t/Ctor","package t; class Ctor { Object f() { return new Dup(); } }");
 await runSqlColdBuild({repoRoot:repo,db});
 // q.Dup shadows the on-demand import in q and joins the fallback candidates.
 await write("q/Dup","package q; public class Dup {}");
 let resolve=await delta({changed:[java("q/Dup")]});
 assert.deepEqual(resolve.closure,{changed:1,names:4},"UseWild, UseQualified (package q), Loose and Ctor (fallback); not Other");
 // Every re-resolved file rebuilds its edges (Ctor's CONSTRUCTS moves without its facts);
 // only q/Dup, UseWild and Loose (now AMBIGUOUS) re-document.
 assert.deepEqual([resolve.edgeFiles,resolve.documentFiles],[5,3]);
 await rm(path.join(repo,java("p1/Dup")));
 resolve=await delta({deleted:[java("p1/Dup")]});
 assert.deepEqual(resolve.closure,{names:4},"UseQualified, UseWild (imports p1), Loose and Ctor enter by names before resolved reference propagation; not Other");
 assert.deepEqual([resolve.edgeFiles,resolve.documentFiles],[4,2],"UseQualified (now unresolved) and Loose (q.Dup unique) re-document");
 }finally{close(db);await rm(repo,{recursive:true,force:true});}
});

test("names bound by text or by a repo-wide lookup re-resolve when a declaration of the name moves",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-text-names-"));const db=openIndexDb(":memory:");ensureSchema(db);
 const java=(name:string)=>`src/main/java/${name}.java`;
 const write=async(name:string,text:string)=>{await mkdir(path.dirname(path.join(repo,java(name))),{recursive:true});await writeFile(path.join(repo,java(name)),text);};
 const compare=async()=>{assertIndexInvariants(db);const oracle=openIndexDb(":memory:");ensureSchema(oracle);try{await runSqlColdBuild({repoRoot:repo,db:oracle});assert.equal(logicalDigest(db).digest,logicalDigest(oracle).digest,JSON.stringify(diffLogical(exportLogical(db),exportLogical(oracle))));}finally{close(oracle);}};
 const delta=async(name:string)=>{const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[java(name)]}});assert.equal(result.ok,true,result.error);assert.equal(result.stages?.mode,"delta",result.stages?.reason);await compare();return result.stages!.resolve.closure;};
 try{
 // An annotation is bound from its text; ext.* is not in the repo.
 await write("u/Use","package u; import ext.*; @Marker class Use {}");
 // A repository's entity argument is looked up by simple name when its FQN is not a repo type.
 await write("r/UserRepository","package r; import ext.User; import ext.Repo; interface UserRepository extends Repo<User> {}");
 // Only the repo-wide fallback can bind Widget here.
 await write("t/Loose","package t; class Loose { Widget w; }");
 await write("s/Host","package s; class Host { void f() { } }");
 await runSqlColdBuild({repoRoot:repo,db});
 await write("qq/Marker","package qq; public @interface Marker {}");
 assert.deepEqual(await delta("qq/Marker"),{changed:1,names:1},"u/Use");
 await write("qq/User","package qq; public class User {}");
 assert.deepEqual(await delta("qq/User"),{changed:1,names:1},"r/UserRepository");
 // Local types count per name: one binds Loose, two leave it AMBIGUOUS, and back.
 await write("s/Host","package s; class Host { void f() { class Widget {} } }");
 assert.deepEqual(await delta("s/Host"),{changed:1,names:1},"t/Loose");
 await write("s/Host","package s; class Host { void f() { class Widget {} } void g() { class Widget {} } }");
 await delta("s/Host");
 // AMBIGUOUS leaves no edge to follow: only the per-name count moved.
 await write("s/Host","package s; class Host { void f() { class Widget {} } }");
 assert.deepEqual(await delta("s/Host"),{changed:1,names:1},"t/Loose");
 }finally{close(db);await rm(repo,{recursive:true,force:true});}
});

test("two deltas applied in either order publish the same index as a full build",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-order-"));const ab=openIndexDb(":memory:"),ba=openIndexDb(":memory:"),full=openIndexDb(":memory:");
 for(const db of [ab,ba,full]) ensureSchema(db);
 const java=(name:string)=>`src/main/java/${name}.java`;
 const write=(name:string,text:string)=>writeFile(path.join(repo,java(name)),text);
 try{
 await mkdir(path.join(repo,"src/main/java"),{recursive:true});
 await write("Base","package demo; public abstract class Base { public abstract int value(); }");
 await write("Impl","package demo; public class Impl extends Base { public int value() { return 1; } }");
 await write("A","package demo; class A { int a(Base b) { return b.value(); } }");
 await write("C","package demo; class C { int c(Impl i) { return 0; } }");
 await runSqlColdBuild({repoRoot:repo,db:ab});await runSqlColdBuild({repoRoot:repo,db:ba});
 // Both edits make C a second caller and A a caller of a new target.
 await write("A","package demo; class A { int a(Base b) { return b.value() + new Impl().value(); } }");
 await write("C","package demo; class C { int c(Impl i) { return i.value(); } }");
 for(const [db,order] of [[ab,["A","C"]],[ba,["C","A"]]] as const) for(const name of order) {
  const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[java(name)]}});assert.equal(result.ok,true,result.error);assert.equal(result.stages?.mode,"delta");
 }
 await runSqlColdBuild({repoRoot:repo,db:full});
 for(const db of [ab,ba,full]) assertIndexInvariants(db);
 assert.equal(logicalDigest(ab).digest,logicalDigest(full).digest,JSON.stringify(diffLogical(exportLogical(ab),exportLogical(full))));
 assert.equal(logicalDigest(ba).digest,logicalDigest(full).digest,JSON.stringify(diffLogical(exportLogical(ba),exportLogical(full))));
 }finally{for(const db of [ab,ba,full]) close(db);await rm(repo,{recursive:true,force:true});}
});


test("dispatch top-16 membership, promotion, reparenting and batches remain full-equivalent",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-dispatch-limit-"));const db=openIndexDb(":memory:");ensureSchema(db);
 const java=(name:string)=>`src/main/java/demo/${name}.java`;
 const write=async(name:string,text:string)=>{await mkdir(path.dirname(path.join(repo,java(name))),{recursive:true});await writeFile(path.join(repo,java(name)),`package demo; ${text}`);};
 const impl=(name:string,parent="Gen",method="public int value() { return 1; }")=>`public class ${name} implements ${parent} { ${method} }`;
 const targets=()=> (db.prepare(`SELECT DISTINCT t.text AS target FROM kg_edge e JOIN sym k ON k.id=e.kind_sym JOIN sym f ON f.id=e.from_sym JOIN sym t ON t.id=e.to_sym WHERE k.text='DISPATCHES_TO' AND f.text LIKE ? ORDER BY t.text`).all(`${java("Gen")}#demo.Gen#value#%`) as Array<{target:string}>).map(row=>/demo\.(I\d+)#/.exec(row.target)?.[1]);
 const compare=async()=>{assertIndexInvariants(db);const full=openIndexDb(":memory:");ensureSchema(full);try{await runSqlColdBuild({repoRoot:repo,db:full});assertIndexInvariants(full);assert.equal(logicalDigest(db).digest,logicalDigest(full).digest,JSON.stringify(diffLogical(exportLogical(db),exportLogical(full))));}finally{close(full);}};
 const delta=async(changed:string[]=[],deleted:string[]=[])=>{const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:changed.map(java),deleted:deleted.map(java)}});assert.equal(result.ok,true,result.error);assert.equal(result.stages?.mode,"delta");await compare();return result.stages!;};
 const ids=Array.from({length:18},(_,index)=>`I${String(index).padStart(2,"0")}`);
 try{
 await write("Gen","public interface Gen { int value(); }");await write("Other","public interface Other { int value(); }");
 for(const name of ids) await write(name,impl(name));
 await write("BaseCaller","class BaseCaller { int run(Gen g) { return g.value(); } }");
 await write("DirectCaller","class DirectCaller { int run(I17 g) { return g.value(); } }");
 await runSqlColdBuild({repoRoot:repo,db});assert.deepEqual(targets(),ids.slice(0,16));
 // An implementation outside the selected set must still update its direct caller.
 await write("I17",impl("I17","Gen","public int value(int n) { return n; }"));
 let stages=await delta(["I17"]);assert.deepEqual(targets(),ids.slice(0,16));
 assert.equal(stages.graphSearch.graphFiles,2,"only I17 and its direct caller re-graph");
 assert.equal(stages.graphSearch.documentFiles,1,"a changed static call edge does not change the caller's search documents");
 await write("I17",impl("I17"));await delta(["I17"]);
 // The 16th changes shape; the 17th is initially excluded, then promoted by deletion.
 await write("I15",impl("I15","Gen","public int value(int n) { return n; }"));
 stages=await delta(["I15"]);assert.deepEqual(targets(),ids.slice(0,15));assert.equal(stages.graphSearch.documentFiles,1);assert.equal(stages.graphSearch.graphFiles,2);
 await rm(path.join(repo,java("I00")));await delta([], ["I00"]);assert.deepEqual(targets(),[...ids.slice(1,15),"I16"]);
 // Reparenting the promoted implementation removes it and brings I17 into the bounded set.
 await write("I16",impl("I16","Other"));await delta(["I16"]);assert.deepEqual(targets(),[...ids.slice(1,15),"I17"]);
 // Batch membership changes reconstruct the pre-job set, rather than considering each edit alone.
 await write("I00",impl("I00"));await write("I16",impl("I16"));await rm(path.join(repo,java("I01")));await rm(path.join(repo,java("I02")));
 await delta(["I00","I16"],["I01","I02"]);assert.deepEqual(targets(),["I00",...ids.slice(3,15),"I16","I17"]);
 // Adding a new earlier identity demotes the former last member.
 await write("I01",impl("I01"));await delta(["I01"]);assert.deepEqual(targets(),["I00","I01",...ids.slice(3,15),"I16"]);
 }finally{close(db);await rm(repo,{recursive:true,force:true});}
});

test("unchanged captured input preserves graph and document rows while visiting only the input",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-cutoff-"));const db=openIndexDb(":memory:"),full=openIndexDb(":memory:");ensureSchema(db);ensureSchema(full);
 const relative="src/main/java/A.java";
 try{
 await mkdir(path.dirname(path.join(repo,relative)),{recursive:true});await writeFile(path.join(repo,relative),"class A { int value() { return 1; } }");await writeFile(path.join(repo,"src/main/java/B.java"),"class B { int call(A a) { return a.value(); } }");await runSqlColdBuild({repoRoot:repo,db});
 const writes=recordWrites(db);const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[relative]}});
 assert.equal(result.ok,true,result.error);assert.equal(result.stages?.mode,"delta");assert.deepEqual([result.stages?.graphSearch.graphFiles,result.stages?.graphSearch.documentFiles],[1,1]);
 const tables=changed(writes);for(const table of ["kg_node","kg_node_owner","kg_edge","kg_edge_owner","entity","search_doc","search_doc_token"]) assert.equal(tables[table],undefined,table);
 await writeFile(path.join(repo,relative),"class A { int value() { return 1; } void extra() {} }");
 const unrelated=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[relative]}});
 assert.equal(unrelated.ok,true,unrelated.error);
 assert.equal(unrelated.stages?.resolve.files,1,"adding extra() cannot change value()");
 assert.deepEqual([unrelated.stages?.graphSearch.graphFiles,unrelated.stages?.graphSearch.documentFiles],[1,1]);
 // An annotation change on the actual target enqueues B. Its resolved facts/static edges are identical: only A rewrites.
 await writeFile(path.join(repo,relative),"class A { @Deprecated int value() { return 1; } void extra() {} }");
 const moved=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[relative]}});assert.equal(moved.ok,true,moved.error);assert.equal(moved.stages?.resolve.files,2);assert.deepEqual([moved.stages?.graphSearch.graphFiles,moved.stages?.graphSearch.documentFiles],[1,1]);
 await runSqlColdBuild({repoRoot:repo,db:full});assert.equal(logicalDigest(db).digest,logicalDigest(full).digest);assertIndexInvariants(db);
 }finally{close(db);close(full);await rm(repo,{recursive:true,force:true});}
});

test("a changed member invalidates its callers without visiting unrelated declarations",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-member-closure-"));const db=openIndexDb(":memory:");ensureSchema(db);
 const java=(name:string)=>`src/main/java/demo/${name}.java`;
 const write=async(name:string,text:string)=>{await mkdir(path.dirname(path.join(repo,java(name))),{recursive:true});await writeFile(path.join(repo,java(name)),`package demo; ${text}`);};
 try{
 await write("Api","public class Api { public int foo() { return 1; } public int bar() { return 2; } }");
 await write("FooCaller","class FooCaller { long call(Api a) { return a.foo(); } }");
 await write("BarCaller","class BarCaller { int call(Api a) { return a.bar(); } }");
 await write("ImportOnly","import demo.Api; class ImportOnly {}");
 await runSqlColdBuild({repoRoot:repo,db});
 await write("Api","public class Api { public long foo() { return 1; } public int bar() { return 2; } }");
 const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[java("Api")]}});
 assert.equal(result.ok,true,result.error);assert.equal(result.stages?.mode,"delta");
 assert.deepEqual(result.stages?.resolve.closure,{changed:1,references:1});
 assert.equal(result.stages?.resolve.files,2);
 const full=openIndexDb(":memory:");ensureSchema(full);try{await runSqlColdBuild({repoRoot:repo,db:full});assertIndexInvariants(db);assert.equal(logicalDigest(db).digest,logicalDigest(full).digest);}finally{close(full);}
 await write("Api","import java.util.List; public class Api { public long foo() { List<String> values = List.of(); return values.size(); } public int bar() { return 2; } }");
 const bodyImport=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[java("Api")]}});
 assert.equal(bodyImport.ok,true,bodyImport.error);assert.deepEqual(bodyImport.stages?.resolve.closure,{changed:1},"an implementation-only import does not change an exported binding");
 const afterImport=openIndexDb(":memory:");ensureSchema(afterImport);try{await runSqlColdBuild({repoRoot:repo,db:afterImport});assertIndexInvariants(db);assert.equal(logicalDigest(db).digest,logicalDigest(afterImport).digest);}finally{close(afterImport);}
 }finally{close(db);await rm(repo,{recursive:true,force:true});}
});

test("member additions, owner modifiers and import-only changes keep dependent graphs full-equivalent",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-member-safety-"));const db=openIndexDb(":memory:");ensureSchema(db);
 const java=(name:string)=>`src/main/java/${name}.java`;
 const write=async(name:string,text:string)=>{await mkdir(path.dirname(path.join(repo,java(name))),{recursive:true});await writeFile(path.join(repo,java(name)),text);};
 const compare=async()=>{assertIndexInvariants(db);const full=openIndexDb(":memory:");ensureSchema(full);try{await runSqlColdBuild({repoRoot:repo,db:full});assert.equal(logicalDigest(db).digest,logicalDigest(full).digest,JSON.stringify(diffLogical(exportLogical(db),exportLogical(full))));}finally{close(full);}};
 const delta=async(name:string)=>{const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[java(name)]}});assert.equal(result.ok,true,result.error);assert.equal(result.stages?.mode,"delta");await compare();return result.stages!;};
 const calls=()=>db.prepare("SELECT COUNT(*) AS n FROM edge e JOIN sym k ON k.id=e.kind_sym JOIN file f ON f.id=e.file_id WHERE k.text='CALLS' AND f.path=?").get(java("Use")) as {n:number};
 const callKinds=()=>db.prepare("SELECT k.text AS kind FROM kg_edge e JOIN sym k ON k.id=e.kind_sym JOIN kg_edge_owner o ON o.edge_id=e.id JOIN sym p ON p.id=o.owner_sym WHERE p.text=? AND k.text IN ('CALLS_EXACT','CALLS_VIRTUAL') ORDER BY k.text").all(java("Use")).map(row=>row.kind);
 try{
 await write("p/Api","package p; public abstract class Api { public int value(int n) { return n; } }");
 await write("Use","class Use { int call(p.Api a) { return a.value(1); } }");
 await write("a/Peer","package a; public class Peer {}");await write("b/Peer","package b; public class Peer {}");
 await write("p/Holder","package p; import a.Peer; public class Holder { public Peer value(Peer p) { return p; } }");
 await write("HolderUse","class HolderUse { void call(p.Holder h, a.Peer p) { h.value(p); } }");
 await runSqlColdBuild({repoRoot:repo,db});assert.equal(calls().n,1);assert.deepEqual(callKinds(),["CALLS_VIRTUAL"]);
 await write("p/Api","package p; public abstract class Api { public int value(int n) { return n; } public int value(String s) { return 0; } }");
 await delta("p/Api");assert.equal(calls().n,0,"new same-arity overload makes the existing call ambiguous");
 await write("p/Api","package p; public abstract class Api { public int value(int n) { return n; } }");await delta("p/Api");assert.equal(calls().n,1);
 await write("p/Api","package p; public final class Api { public int value(int n) { return n; } }");
 await delta("p/Api");assert.deepEqual(callKinds(),["CALLS_EXACT"],"qualified receiver has no import edge to the owner");
 await write("p/Holder","package p; import b.Peer; public class Holder { public Peer value(Peer p) { return p; } }");
 const imports=await delta("p/Holder");assert.ok((imports.resolve.closure?.references??0)>=1,"import rebinding still propagates the changed resolved declaration");
 }finally{close(db);await rm(repo,{recursive:true,force:true});}
});

test("ancestor overload edits rebuild static calls on unchanged declared receivers", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "pipeline-inherited-calls-"));
  const db = openIndexDb(":memory:");
  const relative = (name: string) => `src/main/java/${name}.java`;
  const write = (name: string, source: string) => writeFile(path.join(repo, relative(name)), source);
  const assertCalls = (index: IndexDatabase, expected: number) => {
    const row = index.prepare(`SELECT count(*) AS count FROM edge e JOIN sym k ON k.id = e.kind_sym
      JOIN file f ON f.id = e.file_id WHERE f.path = ? AND k.text = 'CALLS'`).get(relative("Use"));
    assert.equal(row?.count, expected);
  };
  const base = (overload = "") => `class Base { int value(int n) { return n; } ${overload} }`;
  try {
    await mkdir(path.join(repo, "src/main/java"), { recursive: true });
    await write("Base", base());
    await write("Mid", "class Mid extends Base {}");
    await write("Child", "class Child extends Mid { int value() { return 0; } }");
    await write("Use", "class Use { int run(Child receiver) { return receiver.value(1); } }");
    await write("Unrelated", "class Unrelated { int run(Child receiver) { return receiver.value(); } }");
    ensureSchema(db);
    await runSqlColdBuild({ repoRoot: repo, db });
    assertCalls(db, 1);

    for (const [overload, count] of [["int value(String text) { return 0; }", 0], ["", 1]] as const) {
      await write("Base", base(overload));
      const result = await applyBuilderJob({ repoRoot: repo, db, job: { kind: "refresh", changed: [relative("Base")] } });
      assert.equal(result.ok, true, result.error);
      assert.equal(result.stages?.mode, "delta");
      const full = openIndexDb(":memory:");
      try {
        ensureSchema(full);
        await runSqlColdBuild({ repoRoot: repo, db: full });
        assertCalls(full, count);
        assertCalls(db, count);
        assertIndexInvariants(db);
        assert.equal(logicalDigest(db).digest, logicalDigest(full).digest,
          JSON.stringify(diffLogical(exportLogical(db), exportLogical(full))));
      } finally {
        close(full);
      }
      assert.equal(result.stages?.resolve.closure?.["receiver-calls"], 1, "only the caller using the changed method is added");
    }
  } finally {
    close(db);
    await rm(repo, { recursive: true, force: true });
  }
});

test("varargs and array declarations dispatch to the same override across full and delta builds", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "pipeline-varargs-override-"));
  const db = openIndexDb(":memory:");
  const relativePath = "src/main/java/Calls.java";
  const source = (parameter: string) => `class Port { public void send(String... values) {} }
    class Impl extends Port { public void send(${parameter} values) {} }
    class Calls { void run(Port receiver, String[] values) { receiver.send(values); } }`;
  try {
    await mkdir(path.dirname(path.join(repo, relativePath)), { recursive: true });
    await writeFile(path.join(repo, relativePath), source("String[]"));
    ensureSchema(db);
    await runSqlColdBuild({ repoRoot: repo, db });
    const dispatch = db.prepare("SELECT count(*) AS count FROM kg_edge JOIN sym ON sym.id = kg_edge.kind_sym WHERE sym.text = 'DISPATCHES_TO'");
    assert.equal(dispatch.get()?.count, 1);
    await writeFile(path.join(repo, relativePath), source("String[][]"));
    const result = await applyBuilderJob({ repoRoot: repo, db, job: { kind: "refresh", changed: [relativePath] } });
    assert.equal(result.ok, true, result.error);
    assert.equal(dispatch.get()?.count, 0);
  } finally {
    close(db);
    await rm(repo, { recursive: true, force: true });
  }
});

test("overload parameter changes wake callers with no prior static call edge", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "pipeline-parameter-rebind-"));
  const db = openIndexDb(":memory:");
  const relative = (name: string) => `src/main/java/${name}.java`;
  const write = async (name: string, source: string) => {
    const file = path.join(repo, relative(name));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, source);
  };
  const calls = (index: IndexDatabase) => index.prepare(`SELECT count(*) AS count FROM edge e
    JOIN sym k ON k.id = e.kind_sym JOIN file f ON f.id = e.file_id
    WHERE f.path = ? AND k.text = 'CALLS'`).get(relative("Use"))?.count;
  const api = (pkg: string, typeArguments = "<String>") => `import ${pkg}.Peer;
    class Api {
      int select(Peer p) { return 1; } int select(String s) { return 2; }
      int lookup(java.util.List${typeArguments} items) { return 1; } int lookup(String s) { return 2; }
    }`;
  try {
    await write("a/Peer", "package a; public class Peer {}");
    await write("b/Peer", "package b; public class Peer {}");
    await write("Api", api("a"));
    await write("Use", `class Use {
      int run(Api receiver, b.Peer peer) { return receiver.select(peer); }
      int lookup(Api receiver, java.util.List items) { return receiver.lookup(items); }
    }`);
    ensureSchema(db);
    await runSqlColdBuild({ repoRoot: repo, db });
    assert.equal(calls(db), 0);

    for (const [source, expected] of [[api("b"), 1], [api("b", ""), 2]] as const) {
      const before = readBundle(db, relative("Api"));
      await write("Api", source);
      const result = await applyBuilderJob({ repoRoot: repo, db, job: { kind: "refresh", changed: [relative("Api")] } });
      assert.equal(result.ok, true, result.error);
      assert.equal(result.stages?.mode, "delta");
      const full = openIndexDb(":memory:");
      try {
        ensureSchema(full);
        await runSqlColdBuild({ repoRoot: repo, db: full });
        const changed = changedExportIds(before, readBundle(full, relative("Api")));
        assert.equal(changed.oldIds.length, 1, "only the changed method's resolved declaration moves");
        assert.deepEqual(changed.newIds, changed.oldIds, "the method keeps its existing erased key");
        assert.equal(calls(full), expected);
        assert.equal(calls(db), expected);
        assertIndexInvariants(db);
        assert.equal(logicalDigest(db).digest, logicalDigest(full).digest,
          JSON.stringify(diffLogical(exportLogical(db), exportLogical(full))));
      } finally {
        close(full);
      }
    }
  } finally {
    close(db);
    await rm(repo, { recursive: true, force: true });
  }
});

test("refresh uses the full census source roots and ignored directory rules",async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"pipeline-source-membership-"));const db=openIndexDb(":memory:");ensureSchema(db);
 const included="src/main/java/A.java",excluded=["src/integrationTest/java/Integration.java","src/smartDoc/java/Docs.java","src/main/java/build/Generated.java","src/main/java/target/Generated.java"];
 const write=async(relative:string,text:string)=>{await mkdir(path.dirname(path.join(repo,relative)),{recursive:true});await writeFile(path.join(repo,relative),text);};
 try{
 await write(included,"class A {}");for(const relative of excluded)await write(relative,"class Ignored {}");await runSqlColdBuild({repoRoot:repo,db});
 // A row left by an older explicit refresh must also leave the published index.
 const {readBundle,writeBundle}=await import("../java-index/sql/rows.js");const {javaFileId}=await import("../java-index/stable-id.js");
 writeBundle(db,{file:{...readBundle(db,included)!.file,fileId:javaFileId(excluded[0]),relativePath:excluded[0],sourceRoot:"src/integrationTest/java"},types:[],methods:[],fields:[],edges:[]});
 await write(included,"class A { void updated() {} }");for(const relative of excluded)await write(relative,"@#$ invalid ignored Java");
 const result=await applyBuilderJob({repoRoot:repo,db,job:{kind:"refresh",changed:[included,...excluded]}});
 assert.equal(result.ok,true,result.error);assert.equal(result.stages?.mode,"delta");assert.equal(result.stages?.parse.files,1,"explicit paths must not bypass the full source census");assert.equal(result.files,1);
 const full=openIndexDb(":memory:");ensureSchema(full);try{await runSqlColdBuild({repoRoot:repo,db:full});assertIndexInvariants(db);assert.equal(logicalDigest(db).digest,logicalDigest(full).digest,JSON.stringify(diffLogical(exportLogical(db),exportLogical(full))));}finally{close(full);}
 }finally{close(db);await rm(repo,{recursive:true,force:true});}
});

test("registered integrationTest is indexed with test semantics and survives an incremental refresh", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "pipeline-integration-test-"));
  const db = openIndexDb(":memory:");
  const full = openIndexDb(":memory:");
  const sourceRoot = "src/integrationTest/java";
  const relativePath = `${sourceRoot}/例.java`;
  try {
    ensureSchema(db);
    ensureSchema(full);
    await mkdir(path.join(repo, sourceRoot), { recursive: true });
    await writeFile(path.join(repo, "build.gradle.kts"), 'val suite = sourceSets.create("integrationTest") { }');
    await writeFile(path.join(repo, relativePath), "class 例 {}");

    await runSqlColdBuild({ repoRoot: repo, db });
    const initial = readBundle(db, relativePath);
    assert.equal(initial?.file.sourceRoot, sourceRoot);
    assert.equal(initial?.file.sourceSet, "test");
    assert.equal(initial?.types[0]?.simpleName, "例");

    await writeFile(path.join(repo, relativePath), "class 例 { void check() {} }");
    const result = await applyBuilderJob({ repoRoot: repo, db, job: { kind: "refresh", changed: [relativePath] } });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.stages?.mode, "delta");
    assert.equal(readBundle(db, relativePath)?.methods[0]?.name, "check");

    await runSqlColdBuild({ repoRoot: repo, db: full });
    assertIndexInvariants(db);
    assert.equal(logicalDigest(db).digest, logicalDigest(full).digest);
  } finally {
    close(db);
    close(full);
    await rm(repo, { recursive: true, force: true });
  }
});

test("integrationTest resolves declared unit test output and rebuilds when its compile classpath changes", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "pipeline-integration-classpath-"));
  const db = openIndexDb(":memory:");
  const marker = "build.gradle.kts";
  const integration = "src/integrationTest/java/IntegrationCheck.java";
  const unit = "src/test/java/Fixture.java";
  try {
    ensureSchema(db);
    for (const relative of [integration, unit]) {
      await mkdir(path.dirname(path.join(repo, relative)), { recursive: true });
    }
    await writeFile(path.join(repo, unit), "class Fixture {}");
    await writeFile(path.join(repo, integration), "class IntegrationCheck { Fixture fixture; }");
    await writeFile(path.join(repo, marker), `val suite = sourceSets.create("integrationTest") {
      compileClasspath += sourceSets.main.get().output + sourceSets.test.get().output
    }`);
    await runSqlColdBuild({ repoRoot: repo, db });
    assert.equal(readBundle(db, integration)?.fields[0]?.type.resolution.state, "RESOLVED_REPO");
    assert.equal(readBundle(db, integration)?.file.includesUnitTestOutput, true);
    await writeFile(path.join(repo, marker), `val suite = sourceSets.create("integrationTest") {
      runtimeClasspath += sourceSets.main.get().output + sourceSets.test.get().output
    }`);
    const refreshed = await applyBuilderJob({
      repoRoot: repo, db, job: { kind: "refresh", changed: [], buildInputsMoved: true }
    });
    assert.equal(refreshed.ok, true, refreshed.error);
    assert.equal(refreshed.stages?.mode, "full");
    assert.equal(readBundle(db, integration)?.file.includesUnitTestOutput, undefined);
    assert.equal(readBundle(db, integration)?.fields[0]?.type.resolution.state, "UNRESOLVED");
  } finally {
    close(db);
    await rm(repo, { recursive: true, force: true });
  }
});

test("constructor-only references stay out of the closure while two unchanged main declarations keep the fallback ambiguous", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "pipeline-stable-ctors-"));
  const db = openIndexDb(":memory:");
  ensureSchema(db);
  const file = (name: string) => `src/main/java/${name}.java`;
  const write = (name: string, text: string) => writeFile(path.join(root, file(name)), text);
  try {
    await mkdir(path.join(root, "src/main/java"), { recursive: true });
    for (const pkg of ["one", "two", "three"]) await write(pkg, `package ${pkg}; class Query {}`);
    for (let index = 0; index < 401; index++) {
      await write(`Client${index}`, `package client; class Client${index} { Object build() { return new Query(); } }`);
    }
    await write("Ref", "package ref; class Ref { Query value; }");
    await write("Uses", "package use; import three.*; class Uses { Object build() { return new Query(); } }");
    await runSqlColdBuild({ repoRoot: root, db });
    for (const [pkg, expected] of [["three", 2], ["two", 403]] as const) {
      await rm(path.join(root, file(pkg)));
      const delta = await applyBuilderJob({ repoRoot: root, db, job: { kind: "refresh", deleted: [file(pkg)] } });
      assert.equal(delta.stages?.mode, "delta", delta.error);
      const oracle = openIndexDb(":memory:");
      try {
        ensureSchema(oracle);
        await runSqlColdBuild({ repoRoot: root, db: oracle });
        assert.equal(logicalDigest(db).digest, logicalDigest(oracle).digest);
      } finally { close(oracle); }
      assert.equal(delta.stages?.resolve.closure?.names, expected);
    }
  } finally { close(db); await rm(root, { recursive: true, force: true }); }
});

test("overload changes refresh matching receivers and method references without waking imports of unrelated methods", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "pipeline-overload-references-"));
  const db = openIndexDb(":memory:");
  ensureSchema(db);
  const java = (name: string) => `src/main/java/demo/${name}.java`;
  const write = (name: string, text: string) => writeFile(path.join(repo, java(name)), `package demo; ${text}`);
  const api = (extra: string) => `class Api { int find(int n) {return n;} int size(){return 0;} ${extra} }`;
  try {
    await mkdir(path.dirname(path.join(repo, java("Api"))), { recursive: true });
    await write("Api", api(""));
    await write("Call", "class Call { int call(Api api) { return api.find(1); } }");
    await write("Reference", "class Reference { Object ref(Api api) { return api::find; } }");
    await write("Other", "class Other { int other(Api api) { return api.size(); } }");
    await write("Holder", "class Holder { Api api; }");
    await runSqlColdBuild({ repoRoot: repo, db });
    for (const extra of ["int find(String s) {return 2;}", ""]) {
      await write("Api", api(extra));
      const result = await applyBuilderJob({ repoRoot: repo, db, job: { kind: "refresh", changed: [java("Api")] } });
      assert.equal(result.stages?.mode, "delta", result.error);
      const oracle = openIndexDb(":memory:");
      try {
        ensureSchema(oracle);
        await runSqlColdBuild({ repoRoot: repo, db: oracle });
        assert.equal(logicalDigest(db).digest, logicalDigest(oracle).digest);
      } finally { close(oracle); }
      assert.equal(result.stages?.resolve.files, 3, "only Api, Call and Reference need resolution");
    }
  } finally { close(db); await rm(repo, { recursive: true, force: true }); }
});

test("receiver_call uses PRIMARY KEY search, matches subtype/ref/wildcard closures, cleans up orphans, and never scans method.facts", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "pipeline-receiver-call-"));
  const db = openIndexDb(":memory:");
  ensureSchema(db);
  const java = (name: string) => `src/main/java/demo/${name}.java`;
  const write = (name: string, text: string) => writeFile(path.join(repo, java(name)), `package demo; ${text}`);
  try {
    // Verify EXPLAIN QUERY PLAN uses PRIMARY KEY on receiver_call with zero table scans.
    for (const [sql, params] of [
      ["SELECT DISTINCT f.path AS path FROM receiver_call r JOIN file f ON f.id=r.file_id WHERE r.receiver_sym=?", [1]],
      ["SELECT f.path AS path FROM receiver_call r JOIN file f ON f.id=r.file_id WHERE r.receiver_sym=? AND r.name=? AND r.arity=?", [1, "find", 1]]
    ] as const) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail?: string }>;
      assert.ok(
        plan.some(row => typeof row.detail === "string" && row.detail.includes("SEARCH r USING PRIMARY KEY")),
        `expected PRIMARY KEY search for ${sql}, got ${JSON.stringify(plan)}`
      );
      assert.equal(
        plan.some(row => typeof row.detail === "string" && row.detail.includes("SCAN ")),
        false,
        `unexpected table scan for ${sql}: ${JSON.stringify(plan)}`
      );
    }

    await mkdir(path.dirname(path.join(repo, java("Api"))), { recursive: true });
    await write("Api", "class Api { int find(int n) { return n; } int size() { return 0; } }");
    await write("SubApi", "class SubApi extends Api {}");
    await write("SubCall", "class SubCall { int call(SubApi sub) { return sub.find(1); } }");
    await write("RefCaller", "class RefCaller { Object ref(SubApi sub) { return sub::find; } }");
    await write("UnrelatedCaller", "class UnrelatedCaller { int other(Api api) { return api.size(); } }");
    await write("OtherArity", "class OtherArity { int other(Api api) { return api.find(1); } }");
    await runSqlColdBuild({ repoRoot: repo, db });

    // Confirm receiver_call populated both METHOD_INVOCATION (arity >= 0) and METHOD_REFERENCE (arity = -1).
    const initialRows = db.prepare("SELECT name, arity FROM receiver_call").all() as Array<{ name: string; arity: number }>;
    assert.ok(initialRows.some(row => row.name === "find" && row.arity === 1));
    assert.ok(initialRows.some(row => row.name === "find" && row.arity === -1));
    assert.ok(initialRows.some(row => row.name === "size" && row.arity === 0));

    // Corrupt method.facts on UnrelatedCaller (which references Api via api.size()).
    // If receiverCallerPaths fell back to scanning method.facts, decodeFacts would throw on invalid deflate bytes.
    const savedFacts = db.prepare(
      "SELECT m.sym AS sym, m.facts AS facts FROM method m JOIN file f ON f.id=m.file_id WHERE f.path=?"
    ).all(java("UnrelatedCaller")) as Array<{ sym: number; facts: Uint8Array }>;
    assert.ok(savedFacts.length > 0);
    db.prepare("UPDATE method SET facts=? WHERE file_id=(SELECT id FROM file WHERE path=?)")
      .run(Buffer.from([0xff, 0x00, 0xfe]), java("UnrelatedCaller"));

    // Add a 2-arg overload of find on Api: RefCaller (method ref, arity -1) must refresh even though
    // its arity is insensitive, while UnrelatedCaller and 1-arg callers must not be scanned/decompressed.
    await write("Api", "class Api { int find(int n) { return n; } int find(String a, int b) { return b; } int size() { return 0; } }");
    const overloadDelta = await applyBuilderJob({ repoRoot: repo, db, job: { kind: "refresh", changed: [java("Api")] } });
    assert.equal(overloadDelta.ok, true, overloadDelta.error);
    assert.equal(overloadDelta.stages?.mode, "delta");
    // Api, SubApi (hierarchy descendant), and RefCaller (method ref on SubApi::find) refresh edges;
    // receiver-calls adds only RefCaller, and UnrelatedCaller is never touched or decompressed.
    assert.equal(overloadDelta.stages?.resolve.closure?.["receiver-calls"], 1);
    assert.equal(overloadDelta.stages?.resolve.edgeFiles, 3);

    // Restore valid facts on UnrelatedCaller before checking full-build parity.
    const restore = db.prepare("UPDATE method SET facts=? WHERE sym=?");
    for (const row of savedFacts) restore.run(row.facts, row.sym);
    const assertMatchesFull = async () => {
      assertIndexInvariants(db);
      const oracle = openIndexDb(":memory:");
      try {
        ensureSchema(oracle);
        await runSqlColdBuild({ repoRoot: repo, db: oracle });
        assert.equal(logicalDigest(db).digest, logicalDigest(oracle).digest, JSON.stringify(diffLogical(exportLogical(db), exportLogical(oracle))));
      } finally { close(oracle); }
    };
    await assertMatchesFull();

    // Wildcard '*' type change on Api (adding a superinterface) refreshes all receiver callers including UnrelatedCaller.
    await write("Marker", "interface Marker {}");
    await write("Api", "class Api implements Marker { int find(int n) { return n; } int find(String a, int b) { return b; } int size() { return 0; } }");
    const starDelta = await applyBuilderJob({ repoRoot: repo, db, job: { kind: "refresh", changed: [java("Marker"), java("Api")] } });
    assert.equal(starDelta.ok, true, starDelta.error);
    assert.equal(starDelta.stages?.mode, "delta");
    await assertMatchesFull();

    // Delete caller files and verify zero orphaned receiver_call rows remain.
    await rm(path.join(repo, java("SubCall")));
    await rm(path.join(repo, java("RefCaller")));
    const deleteDelta = await applyBuilderJob({
      repoRoot: repo,
      db,
      job: { kind: "refresh", deleted: [java("SubCall"), java("RefCaller")] }
    });
    assert.equal(deleteDelta.ok, true, deleteDelta.error);
    const orphansAfterDelete = db.prepare(
      "SELECT count(*) AS n FROM receiver_call r WHERE NOT EXISTS (SELECT 1 FROM file f WHERE f.id=r.file_id)"
    ).get() as { n: number };
    assert.equal(orphansAfterDelete.n, 0);
    const remainingRefs = db.prepare("SELECT count(*) AS n FROM receiver_call WHERE arity=-1").get() as { n: number };
    assert.equal(remainingRefs.n, 0);
    await assertMatchesFull();

    // clearIndexData must cascade-delete all receiver_call rows with zero orphans.
    clearIndexData(db);
    const remainingAfterClear = db.prepare("SELECT count(*) AS n FROM receiver_call").get() as { n: number };
    assert.equal(remainingAfterClear.n, 0);
  } finally {
    close(db);
    await rm(repo, { recursive: true, force: true });
  }
});

test("573 local Java changes publish one delta identical to cold build", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "w7-wide-"));
  const db = openIndexDb(":memory:"), full = openIndexDb(":memory:");
  try {
    ensureSchema(db); ensureSchema(full);
    await mkdir(path.join(repo, "src/main/java"), { recursive: true });
    const changed = Array.from({ length: 573 }, (_, i) => "src/main/java/C" + i + ".java");
    const write = async (prefix: string) => {
      for (const [i, name] of changed.entries()) await writeFile(path.join(repo, name), prefix + "class C" + i + " {}");
    };
    await write("");
    await runSqlColdBuild({ repoRoot: repo, db });
    await write("// 变更\n");
    const delta = await applyBuilderJob({ repoRoot: repo, db, escalation: "report", job: { kind: "refresh", changed } });
    assert.equal(delta.ok, true, delta.escalation ?? delta.error);
    assert.equal(delta.stages?.mode, "delta");
    assert.equal(delta.stages?.parse.files, 573);
    await runSqlColdBuild({ repoRoot: repo, db: full });
    assert.equal(logicalDigest(db).digest, logicalDigest(full).digest);
  } finally { close(db); close(full); await rm(repo, {recursive:true, force:true}); }
});

test("delta seal covers an unchanged caller when its receiver becomes resolvable", async () => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), "pipeline-receiver-resolution-"));
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    const dir = "src/main/java/demo";
    await mkdir(path.join(repoRoot, dir), { recursive: true });
    await writeFile(path.join(repoRoot, dir, "Caller.java"), "package demo; class Caller { void use(Api api) { api.run(); } }");
    await runSqlColdBuild({ repoRoot, db });
    assert.equal(db.prepare("SELECT 1 FROM receiver_call").get(), undefined);
    const api = dir + "/Api.java";
    await writeFile(path.join(repoRoot, api), "package demo; class Api { void run() {} }");
    const result = await applyBuilderJob({ repoRoot, db, job: { kind: "refresh", changed: [api] } });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.stages?.mode, "delta");
    assert.ok(db.prepare("SELECT 1 FROM receiver_call WHERE name='run'").get());
    const { deltaScopes } = await import("../java-index/snapshot/seal-worker.js");
    const scope = deltaScopes(db).get("receiver_call");
    assert.ok(scope);
    assert.ok(db.prepare(`SELECT 1 FROM receiver_call t WHERE t.name='run' AND ${scope}`).get());
  } finally {
    close(db);
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("mybatis_type_ref uses PRIMARY KEY search, matches XML-only type deltas, cleans up orphans, and never scans unrelated mapper blobs", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "pipeline-mybatis-type-ref-"));
  const db = openIndexDb(":memory:");
  ensureSchema(db);
  const java = (rel: string) => `src/main/java/${rel}.java`;
  const res = (name: string) => `src/main/resources/${name}.xml`;
  const write = async (rel: string, text: string) => {
    await mkdir(path.dirname(path.join(repo, rel)), { recursive: true });
    await writeFile(path.join(repo, rel), text);
  };
  const assertMatchesFull = async () => {
    assertIndexInvariants(db);
    const oracle = openIndexDb(":memory:");
    try {
      ensureSchema(oracle);
      await runSqlColdBuild({ repoRoot: repo, db: oracle });
      assertIndexInvariants(oracle);
      assert.equal(logicalDigest(db).digest, logicalDigest(oracle).digest, JSON.stringify(diffLogical(exportLogical(db), exportLogical(oracle))));
    } finally { close(oracle); }
  };
  try {
    // Verify EXPLAIN QUERY PLAN uses PRIMARY KEY on mybatis_type_ref with zero table scans.
    for (const [sql, params] of [
      ["SELECT DISTINCT r.namespace AS namespace FROM mybatis_type_ref t JOIN mybatis_resource r ON r.path=t.path WHERE t.name=? AND r.namespace IS NOT NULL", ["demo.Dto"]],
      ["SELECT DISTINCT r.namespace AS namespace FROM mybatis_type_ref t JOIN mybatis_resource r ON r.path=t.path WHERE t.name IN (?,?) AND r.namespace IS NOT NULL", ["demo.Dto", "Dto"]]
    ] as const) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail?: string }>;
      assert.ok(
        plan.some(row => typeof row.detail === "string" && row.detail.includes("SEARCH t USING PRIMARY KEY")),
        `expected PRIMARY KEY search for ${sql}, got ${JSON.stringify(plan)}`
      );
      assert.equal(
        plan.some(row => typeof row.detail === "string" && row.detail.includes("SCAN ")),
        false,
        `unexpected table scan for ${sql}: ${JSON.stringify(plan)}`
      );
    }

    await write(java("demo/Mapper"), "package demo; interface Mapper { Object find(Object arg); }");
    await write(java("demo/OtherMapper"), "package demo; interface OtherMapper { Object other(); }");
    await write(java("demo/Dto"), "package demo; public class Dto {}");
    await write(java("demo/Param"), "package demo; public class Param {}");
    await write(java("demo/Row"), "package demo; public class Row {}");
    await write(res("Mapper"), [
      '<mapper namespace="demo.Mapper">',
      '  <resultMap id="rowMap" type="Row"/>',
      '  <select id="find" parameterType="demo.Param" resultType="demo.Dto">select 1</select>',
      '</mapper>'
    ].join("\n"));
    await write(res("OtherMapper"), '<mapper namespace="demo.OtherMapper"><select id="other" resultType="demo.UnrelatedTarget">select 1</select></mapper>');
    await runSqlColdBuild({ repoRoot: repo, db });

    // Confirm mybatis_type_ref stores both raw names and trailing simple names.
    const refs = db.prepare("SELECT name FROM mybatis_type_ref WHERE path=? ORDER BY name").all(res("Mapper")) as Array<{ name: string }>;
    assert.deepEqual(refs.map(r => r.name), ["Dto", "Param", "Row", "demo.Dto", "demo.Param"]);

    // Verify deltaScopes includes mybatis_type_ref alongside mybatis_resource.
    const { deltaScopes } = await import("../java-index/snapshot/seal-worker.js");
    const scopes = deltaScopes(db);
    assert.equal(scopes.has("mybatis_type_ref"), true);
    assert.equal(scopes.get("mybatis_type_ref"), undefined);

    // Corrupt mybatis_resource.facts on OtherMapper: editing an unrelated Java DTO must not decompress any mapper blob.
    const savedOther = db.prepare("SELECT facts FROM mybatis_resource WHERE path=?").get(res("OtherMapper")) as { facts: Uint8Array } | undefined;
    assert.ok(savedOther);
    db.prepare("UPDATE mybatis_resource SET facts=? WHERE path=?").run(Buffer.from([0xff, 0x00, 0xfe]), res("OtherMapper"));

    await write(java("demo/UnrelatedDto"), "package demo; public class UnrelatedDto {}");
    const unrelatedDelta = await applyBuilderJob({ repoRoot: repo, db, job: { kind: "refresh", changed: [java("demo/UnrelatedDto")] } });
    assert.equal(unrelatedDelta.ok, true, unrelatedDelta.error);
    assert.equal(unrelatedDelta.stages?.mode, "delta");

    // Restore valid facts on OtherMapper before checking cold-build parity across add/rename/move/delete.
    db.prepare("UPDATE mybatis_resource SET facts=? WHERE path=?").run(savedOther.facts, res("OtherMapper"));
    await assertMatchesFull();

    // Rename Dto -> RenamedDto (resultType FQN), move Row to otherpkg (resultMap simple name), and delete Param (parameterType FQN).
    await write(java("demo/Dto"), "package demo; public class RenamedDto {}");
    const renameDelta = await applyBuilderJob({ repoRoot: repo, db, job: { kind: "refresh", changed: [java("demo/Dto")] } });
    assert.equal(renameDelta.ok, true, renameDelta.error);
    assert.equal(renameDelta.stages?.mode, "delta");
    await assertMatchesFull();

    await rm(path.join(repo, java("demo/Row")));
    await write(java("otherpkg/Row"), "package otherpkg; public class Row {}");
    const moveDelta = await applyBuilderJob({ repoRoot: repo, db, job: { kind: "refresh", changed: [java("otherpkg/Row")], deleted: [java("demo/Row")] } });
    assert.equal(moveDelta.ok, true, moveDelta.error);
    assert.equal(moveDelta.stages?.mode, "delta");
    await assertMatchesFull();

    await rm(path.join(repo, java("demo/Param")));
    const deleteTypeDelta = await applyBuilderJob({ repoRoot: repo, db, job: { kind: "refresh", deleted: [java("demo/Param")] } });
    assert.equal(deleteTypeDelta.ok, true, deleteTypeDelta.error);
    assert.equal(deleteTypeDelta.stages?.mode, "delta");
    await assertMatchesFull();

    // Update Mapper.xml: diff-sync removes old refs and adds new refs without touching unchanged refs.
    await write(res("Mapper"), '<mapper namespace="demo.Mapper"><select id="find" resultType="demo.RenamedDto">select 1</select></mapper>');
    const updateXmlDelta = await applyBuilderJob({ repoRoot: repo, db, job: { kind: "resources", changed: [res("Mapper")] } });
    assert.equal(updateXmlDelta.ok, true, updateXmlDelta.error);
    const updatedRefs = db.prepare("SELECT name FROM mybatis_type_ref WHERE path=? ORDER BY name").all(res("Mapper")) as Array<{ name: string }>;
    assert.deepEqual(updatedRefs.map(r => r.name), ["RenamedDto", "demo.RenamedDto"]);
    await assertMatchesFull();

    // Delete Mapper.xml and verify ON DELETE CASCADE leaves zero orphaned mybatis_type_ref rows.
    await rm(path.join(repo, res("Mapper")));
    const deleteXmlDelta = await applyBuilderJob({ repoRoot: repo, db, job: { kind: "resources", deleted: [res("Mapper")] } });
    assert.equal(deleteXmlDelta.ok, true, deleteXmlDelta.error);
    const mapperRefs = db.prepare("SELECT count(*) AS n FROM mybatis_type_ref WHERE path=?").get(res("Mapper")) as { n: number };
    assert.equal(mapperRefs.n, 0);
    const orphans = db.prepare(
      "SELECT count(*) AS n FROM mybatis_type_ref t WHERE NOT EXISTS (SELECT 1 FROM mybatis_resource r WHERE r.path=t.path)"
    ).get() as { n: number };
    assert.equal(orphans.n, 0);
    await assertMatchesFull();

    // clearIndexData must cascade-delete all remaining mybatis_type_ref rows.
    clearIndexData(db);
    const afterClear = db.prepare("SELECT count(*) AS n FROM mybatis_type_ref").get() as { n: number };
    assert.equal(afterClear.n, 0);
  } finally {
    close(db);
    await rm(repo, { recursive: true, force: true });
  }
});
