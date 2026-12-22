"""Replace named functions in the SHA-512-pinned, unminified host. Fail on drift."""
import posixpath
import re
from textwrap import dedent, indent

ROOT = 'data/build/dist/host/'
CLI = ROOT + 'cli-adapters/'


class Module:
    def __init__(self, text):
        self.text = text

    def between(self, start, end, value):
        if self.text.count(start) != 1:
            raise ValueError('Expected a unique upstream section: ' + start)
        a = self.text.index(start)
        b = self.text.index(end, a + len(start))
        self.text = self.text[:a] + dedent(value).strip('\n') + '\n' + self.text[b:]

    def function(self, name, source):
        matches = list(re.finditer(r'^(?:export )?function ' + name + r'\([^\n]*\) \{\n', self.text, re.M))
        if len(matches) != 1:
            raise ValueError('Expected one function ' + name)
        match = matches[0]
        end = self.text.index('\n}', match.end()) + 2
        body = '' if source is None else match[0] + indent(dedent(source).strip(), '    ') + '\n}'
        self.text = self.text[:match.start()] + body + self.text[end:]


def registry(m):
    m.text += """
function preferenceFields(row) {
    if (!row) return undefined;
    const {adapterId,modelId,effortId,serviceTierId,translationEnabled,nativeApprovalMode,
        origin,parentSessionId,teamId,roleSlug}=row;
    return {adapterId,modelId,effortId,serviceTierId,translationEnabled,nativeApprovalMode,
        origin,parentSessionId,teamId,roleSlug};
}
"""
    m.between('        // A resolved child route owns', '        this.sessions.set(sessionId, normalized);', indent_body("""
        const sources=[config,previous,{delegatedTargets:this.delegatedTargets.get(sessionId)}];
        const targetRef=i=>sources[i]?.delegatedTargets===undefined ? undefined :
            {index:i,length:sources[i].delegatedTargets.length};
        const opaque=['credentialRefs','roleSnapshot','antigravityOrchestrator'];
        const fields=(obj,i)=>{
            if (!obj) return undefined;
            const {providerId,providerSessionId,rawStoreRef,continuationId,teamMemberId,
                zcodeReplyLanguage,delegationDepth,roleInstructionsDelivered}=obj;
            const row={...preferenceFields(obj),providerId,providerSessionId,rawStoreRef,continuationId,
                teamMemberId,zcodeReplyLanguage,delegationDepth,roleInstructionsDelivered,delegatedTargets:targetRef(i)};
            for (const key of opaque) if (obj[key]!==undefined) row[key]=i;
            return row;
        };
        const decision=decide('binding.select',{config:fields(config,0),previous:fields(previous,1),
            cached:targetRef(2),remembered:preferenceFields(remembered),inherit:options.inheritSelection,
            remember:options.rememberPreference});
        const normalized=decision.config;
        for (const key of [...opaque,'delegatedTargets']) if (normalized[key]!==undefined)
            normalized[key]=sources[normalized[key]][key];
    """,8))
    m.between('        if (options.rememberPreference !== false && normalized.teamId', '        return normalized;', indent_body("""
        if (decision.remember) this.rememberPreference(config.adapterId, normalized, decision.mode);
    """,8))
    m.between('        this.preferences.clear();\n        for (const [rawAdapterId, preference]', '        this.preferences.set(adapterId, preference);\n        this.persistPreferences();', indent_body("""
        const entries=decide('binding.sync',value);
        this.preferences.clear();
        for (const [id,row] of entries) this.preferences.set(id,row);
    }
    findRememberedPreference(adapterId) {
        const records=this.sessionStore?.list({includeArchived:true,adapterId})??[];
        const value=decide('binding.find',records.map(preferenceFields));
        if (value===null) return undefined;
        this.preferences.set(adapterId,value);
        return value;
    }
    rememberPreference(adapterId, config, rememberMode = true) {
        const preference=decide('binding.change',{previous:this.preferences.get(adapterId),
            config:preferenceFields(config),mode:rememberMode});
        if (preference===null) return;
    """,8))
    m.between('        const targets = [...(this.delegatedTargets.get(id)', '    }\n    /** 读取宿主原生 Session', indent_body("""
        const grants=this.delegatedTargets.get(id)??this.sessionStore?.get(id)?.delegatedTargets??[];
        const records=(this.sessionStore?.list({includeArchived:true})??[]).map(preferenceFields);
        return decide('binding.delegated',{id,grants,records});
    """,8))
    # Public getSession() strips archive metadata. Only expose a boolean to delivery.
    m.between('    stageRecoveredBackgroundTurn(reply) {','    async recoverBackgroundTurns(sessionId)',indent_body("""
        isBackgroundTurnBound(turn,driver) {
            const id=turn.sessionId;
            const stored=this.sessionStore?.get(id);
            const current=this.sessions.get(id)??stored;
            return decide('delivery.bound',{driver,adapter:current?.adapterId,expected:turn.providerSessionId,
                enabled:this.isEnabled(current?.adapterId),provider:current?.providerSessionId??stored?.providerSessionId,
                storedAdapter:stored?.adapterId,storedProvider:stored?.providerSessionId,hasStore:!!this.sessionStore,
                status:stored?.status,archiving:this.archivingSessions.has(id),disposed:this.disposed});
        }
        stageRecoveredBackgroundTurn(reply) {
            if (!this.isBackgroundTurnBound(reply,'zcode')) return false;
            this.drivers.get('zcode')?.stageRecoveredBackgroundTurn?.(reply.sessionId, reply);
            return true;
        }
    """,4))
    m.between('                const binding = this.sessions.get(turn.sessionId)', '                    listener(turn);',
              indent_body('if (this.isBackgroundTurnBound(turn,driver.descriptor.id))',16))
    m.text=m.text.replace('                    listener(turn);','                    listener(turn,driver.descriptor.id);')
    m.text=m.text.replace("        const driver = this.drivers.get(binding.adapterId);\n        const replies =",
        """        if (!this.isBackgroundTurnBound({sessionId,providerSessionId:binding.providerSessionId},'zcode')) return [];
        const driver = this.drivers.get(binding.adapterId);
        const replies =""")
    m.between('            const providerSessionId = result?.providerSessionId?.trim();', '        }\n        catch {', indent_body("""
        return decide('session.fork',{id:result?.providerSessionId,reference:result?.rawStoreRef,
            previousId:input.providerSessionId,previousReference:input.rawStoreRef});
    """,12))
    m.text=m.text.replace("!binding || binding.status === 'archived' || binding.adapterId !== 'zcode' || !binding.providerSessionId",
        "!decide('delivery.recoverable',{adapter:binding?.adapterId,status:binding?.status,provider:binding?.providerSessionId})")
    m.function('catalogHasModels', """return decide('catalog', {fallback:catalog.fallback,counts:catalog.groups.map(g=>g.models.length)});""")
    m.function('isFreshProviderState', """return decide('fresh',{age:Date.now()-Date.parse(checkedAt),ttl:ttlMs});""")
    m.function('mergePreferenceRecords', """return decide('session.preferences',{legacy,configured});""")
    m.function('normalizePreference', None)
    m.function('hasMissingPreferences', """return decide('session.missing',{legacy,configured});""")
    m.function('hasText', None)
    m.function('mergeDshNativeSelection', """
        if (config.adapterId !== 'dsh') return config;
        const update = decide('session.selection', {adapter:config.adapterId,
            current:currentSelection,session:session?.modelSelection,row:session?.record?.rows?.modelSelection});
        return update === null ? config : {...config,...update};
    """)
    m.function('mergeStoredSessionFields', """
        const keys=Object.keys(config).filter(k=>config[k]!==undefined);
        const {adapterId,nativeApprovalMode,providerSessionId,rawStoreRef,modelId,effortId,serviceTierId,
            translationEnabled,zcodeReplyLanguage,antigravityOrchestrator,delegatedTargets}=stored??{};
        const update=decide('session.resume',{adapter:config.adapterId,keys,stored:stored && {
            adapterId,nativeApprovalMode,providerSessionId,rawStoreRef,modelId,effortId,serviceTierId,
            translationEnabled,zcodeReplyLanguage,antigravityOrchestrator,delegatedTargets}});
        return update === null ? config : {...config,...update};
    """)
    m.function('autoCompactionDue', """
        return decide('compact',{tokens:usage?.contextTokens,window:usage?.contextWindow,
            threshold:usage?.autoCompactThresholdTokens,used:usage?.contextUsageRatio,
            ratio,overridden:ratioOverridden});
    """)


def store(m):
    m.text="import {isProxy} from 'node:util/types';\n"+m.text
    m.between('            // 自身日志没有外部证据', '        return { migrated, unresolved };', indent_body("""
            const current=this.records.get(evidence.sessionId);
            const record=current && {status:current.status,adapterId:current.adapterId};
            const patch=decide('session.migrate',{evidence,record});
            if (patch==='defer') pendingInheritance.push(evidence);
            else if (patch==='unresolved') unresolved++;
            else if (patch) { this.upsert(evidence.sessionId,patch); migrated++; }
        }
        for (const evidence of pendingInheritance) {
            const current=this.records.get(evidence.sessionId);
            const record=current && {status:current.status,adapterId:current.adapterId};
            const source=this.records.get(evidence.parentSessionId);
            const parent=source && {...sessionFields(source),antigravityOrchestrator:source.antigravityOrchestrator};
            const patch=decide('session.migrate',{evidence,record,inherit:true,parent});
            if (patch) { this.upsert(evidence.sessionId,patch); migrated++; }
        }
    """,8))
    m.text += """
// Only plain scalar records can use the shorter wire format. If either
// argument carries provider metadata, a role or any new field, use the
// complete Rust merge. Session IDs and timestamps stay on this store.
const scalarFields=new Set(['adapterId','status','nativeApprovalMode','title',
    'providerSessionId','modelId','effortId','serviceTierId','providerId','cwd']);
const scalarRecordFields=new Set([...scalarFields,'dshSessionId','updatedAt','createdAt']);
function isScalarRow(value,allowed) {
    if (!value || isProxy(value) || Object.getPrototypeOf(value)!==Object.prototype) return false;
    for (const key of Reflect.ownKeys(value)) {
        if (!allowed.has(key)) return false;
        // Checking eligibility must not invoke getters before the full merge.
        const field=Object.getOwnPropertyDescriptor(value,key);
        if (!field?.enumerable || !Object.hasOwn(field,'value')
            || (typeof field.value!=='string' && field.value!==undefined)) return false;
    }
    return true;
}
function sessionFields(input) {
    const output = {};
    for (const key of ['dshSessionId','adapterId','modelId','effortId','serviceTierId','providerId',
        'providerSessionId','rawStoreRef','nativeApprovalMode','origin','parentSessionId','delegationDepth',
        'translationEnabled','delegatedTargets','roleSlug','roleInstructionsDelivered','zcodeReplyLanguage',
        'continuationId','teamId','teamMemberId','lastError','status','createdAt','updatedAt','cwd',
        'providerState','providerStateReason','providerCheckedAt']) {
        if (input[key]!==undefined) output[key]=input[key];
    }
    return output;
}
"""
    m.between('        return [...this.records.values()]\n            .filter', '    }\n    /** 浏览器会话行', indent_body("""
        const all=[...this.records.values()];
        const items=all.map(({status,adapterId})=>({status,adapterId}));
        return decide('session.visible',{items,archived:options.includeArchived,filter:options.adapterId})
            .map(i=>({...all[i]})).sort((left,right)=>right.updatedAt.localeCompare(left.updatedAt));
    """,8))
    m.between('        if (!isRecord(value))\n            return;\n        if (typeof value.dshSessionId', '    }\n    schedulePersist', indent_body("""
        if (!isRecord(value)) return;
        const existing=keepNewer ? this.records.get(value.dshSessionId) : undefined;
        const record=decide('session.hydrate',{resetActive,
            existingNewer:existing!==undefined && typeof value.updatedAt==='string' && existing.updatedAt.localeCompare(value.updatedAt)>0,
            record:{...sessionFields(value),title:normalizeSessionTitle(value.title)?.toWellFormed(),
                roleSnapshot:parseSessionRoleSnapshot(value.roleSnapshot),
                antigravityOrchestrator:readAntigravityOrchestratorSelection(value.antigravityOrchestrator),
                credentialRefs:Array.isArray(value.credentialRefs) ? normalizeCredentialRefs(value.credentialRefs) : undefined}});
        if (record) this.records.set(record.dshSessionId,record);
    """,8))
    m.between('        const { providerStateReason: _previousReason, ...base }', '    }\n    async flush', indent_body("""
        const {providerState,providerStateReason,rawStoreRef}=previous;
        const {state,checkedAt,reason,rawStoreRef:ref}=patch;
        const update=decide('session.probe',{before:{providerState,providerStateReason,rawStoreRef},
            patch:{state,checkedAt,reason,rawStoreRef:ref}});
        const record={...previous,providerState:update.state,providerCheckedAt:update.timestamp};
        if (update.reason===null) delete record.providerStateReason;
        else record.providerStateReason=update.reason;
        if (update.reference!==null) record.rawStoreRef=update.reference;
        if (sameRecord(previous,record)) return {...previous};
        this.records.set(sessionId,record);
        if (update.persist) this.schedulePersist();
        return {...record};
    """,8))
    m.text=m.text.replace("if (previous.status === 'archived')", "if (!decide('session.archive',{status:previous.status}))")
    for name in ['normalizeAdapterId','isStatus','isProviderState','isSessionOrigin','finiteNonNegativeInteger']:
        m.function(name,None)

    m.function('normalizeDelegatedTargets', "return decide('session.targets',value);")
    m.between('        const adapterId = normalizeAdapterId(patch.adapterId', '        if (base !== undefined && sameRecord', indent_body("""
        if (isScalarRow(previous,scalarRecordFields) && isScalarRow(patch,scalarFields)) {
            const update=decide('session.scalarPatch',[previous.adapterId,previous.status,
                patch.adapterId,patch.status,patch.nativeApprovalMode,
                normalizeSessionTitle(patch.title?.trim())?.toWellFormed(),patch.providerSessionId,
                patch.modelId,patch.effortId,patch.serviceTierId,patch.providerId,patch.cwd]);
            if (update) {
                if (Object.keys(update).every(k=>previous[k]===update[k])) return {...previous};
                const next={...previous,...update,updatedAt:now};
                this.records.set(sessionId,next);
                this.schedulePersist();
                return {...next};
            }
        }
        const record = decide('session.upsert', {sessionId,now,previous,patch:{
            ...sessionFields(patch),antigravityOrchestrator:patch.antigravityOrchestrator,
            title:normalizeSessionTitle(patch.title?.trim())?.toWellFormed(),
            roleSnapshot:parseSessionRoleSnapshot(patch.roleSnapshot),
            credentialRefs:patch.credentialRefs===undefined ? undefined : normalizeCredentialRefs(patch.credentialRefs)
        }});
        const base=previous?.adapterId===record.adapterId ? previous : undefined;
    """, 8))


def indent_body(source, n):
    # A leading non-space line retains indentation inside Module.between.
    return '// Local Rust policy\n' + indent(dedent(source).strip(), ' ' * n)


def roles(m):
    m.function('validateRoleInput', """
        const {name,description,avatar,accentColor,adapterId,providerId,modelId,effortId,serviceTierId}=input;
        const instructions=typeof input.instructions==='string' ? input.instructions : '';
        const record=decide('role',{slug,name,description,avatar,accentColor,adapterId,providerId,modelId,
            effortId,serviceTierId,instructionsLength:instructions.length,portraits:BUILTIN_ROLE_AVATAR_IDS});
        return {...record,instructions,updatedAt:new Date().toISOString()};
    """)
    m.function('optionalTrimmed',None)


def delegation(m):
    m.between('    if (!turn?.childAssignments.size)', '    return `Children for', indent_body("""
        if (!turn) return undefined;
        const group=decide('children',{targets:turn.orderedTargets,children:[...turn.childAssignments],
            ...('childId' in selection ? {childId:selection.childId} : {assignmentId:selection.assignmentId})});
        if (!group) return undefined;
        const childId=decide('handoff',group.children.map(id=>({id,completed:!!isCompleted(id)})));
        if (childId===null) return undefined;
        const id=group.id;
        const remaining=delegationAssignmentLines(group.remaining);
    """,4))
    m.function('isDelegationTargetAllowed', """
        const targets=authorizations.get(sessionId.trim())?.orderedTargets;
        return decide('session.allowed',{targets,id:adapterId.trim()});
    """)
    m.function('getDelegationTarget', """
        const targets=authorizations.get(sessionId.trim())?.orderedTargets;
        const index=decide('session.target',{targets,id:adapterId.trim(),role:roleSlug});
        return index===null ? undefined : targets[index];
    """)
    m.between('    const normalized = new Set();','    clearDelegationAuthorization(id);',indent_body("""
        const orderedTargets = decide('session.authTargets',targets);
        const normalized = new Set(orderedTargets.map(t=>t.adapterId));
    """, 4))
    m.between('    const id = assignmentId?.trim();\n    if (!id && !turn?.orderedTargets.some(target => target.assignmentIds?.length))\n        return undefined;\n    if (turn && id', '    const choices = delegationAssignmentLines', indent_body("""
        const verdict=decide('session.start',{targets:turn?.orderedTargets,assignmentId,
            adapterId:adapterId.trim(),roleSlug});
        if (verdict===null) return undefined;
        if (verdict===true && turn) {
            const id=assignmentId.trim();
            return childId=>{turn.childAssignments.set(childId,id);};
        }
    """,4))
    m.function('delegationFollowupError', """
        const turn=authorizations.get(sessionId.trim());
        const verdict=decide('session.followup',{targets:turn?.orderedTargets,assignmentId,bound:turn?.childAssignments.get(childId)});
        if (verdict!==false) return undefined;
        return 'DELEGATE_ASSIGNMENT_MISMATCH: Send requires the assignment_id and child session from the same assignment in this turn.';
    """)
    m.function('getSingleDelegationTarget', """
        const targets=authorizations.get(sessionId.trim())?.orderedTargets;
        const index=decide('session.single',{targets,assignmentId});
        return index===null ? undefined : targets[index];
    """)


def feature(m):
    m.function('resolveParentAdapter', """
        const facts={adapter:session.adapterId,team:session.teamId,provider:providerId,
            prefer:preferSelectedExternal,last:lastUsedProvider,enabled:registry.enabledAdapterIds()};
        const selected=decide('binding.parent',facts);
        if (selected!==null) return selected;
        const source=readModelSource();
        return decide('binding.parent',{...facts,source:source==null ? null : {
            provider:source.provider,adapterId:source.adapterId,plugin:source.plugin}});
    """)


def child_dispatch(m):
    m.between('        const sameRoleAdapter = resolvedRole', '        const delegation = getDelegationAttachmentContext', indent_body("""
        const target=getDelegationTarget(parentId,adapterId,requestedRoleSlug);
        const role=resolvedRole && {adapterId:resolvedRole.adapterId,providerId:resolvedRole.providerId,
            modelId:resolvedRole.modelId,effortId:resolvedRole.effortId,serviceTierId:resolvedRole.serviceTierId};
        const {modelId,effortId,serviceTierId,providerId}=decide('binding.child',{
            adapter:adapterId,request:request.modelId,target,role});
    """,8))
    m.text=m.text.replace('sameRoleAdapter && resolvedRole.providerId ? { providerId: resolvedRole.providerId }',
        'providerId ? { providerId }')
    if 'sameRoleAdapter' in m.text:
        raise ValueError('Unresolved child model selection')


def history(m):
    m.between('    const events = snapshotEvents(record);', '    const parentSessionId =', indent_body("""
        const events=[];
        for (const event of snapshotEvents(record)) {
            const data=event?.data, source=data?.message?.source;
            if (!source && !data?.adapterId && !data?.provider) continue;
            events.push({type:event?.type,provider:data?.provider,adapter:data?.adapterId,
                sourceProvider:source?.provider,sourceAdapter:source?.adapterId,plugin:source?.plugin});
        }
        const {adapterId,external}=decide('history',{events,known:[...KNOWN_CLI_ADAPTER_IDS]});
    """,4))
    m.function('addCandidate',None)


def plan(m):
    m.function('readAgentPlan', """
        if (!Array.isArray(value) || value.length>200) return undefined;
        const rows=[];
        for (const row of value) {
            const content=row?.[field];
            if (typeof content!=='string' || !content.isWellFormed() || typeof row.status!=='string'
                || !row.status.isWellFormed()) return undefined;
            rows.push({[field]:content,status:row.status});
        }
        return decide('plan',{value:rows,field}) ?? undefined;
    """)
    m.function('readToolPlan', """
        // Transport gate: do not serialize the contents of unrelated tools.
        if (typeof input!=='string' || input.length>128000 || !/^(?:todowrite|write_todos|update_plan)$/i.test(name)
            || !input.isWellFormed()) return undefined;
        return decide('toolPlan',{name,input}) ?? undefined;
    """)


def eviction(m):
    m.between('        const ordered = [...records.values()].sort(', '        await Promise.all([...selected].map', indent_body("""
        const candidates=[...records.values()];
        const handles=candidates.map(r=>({eligible:isSafeToEvict(r),at:r.lastUsedAt}));
        const selected=decide('sweep',{handles,now:current,ttl:idleTtlMs,cap:maxOpenHandles});
    """,8))
    m.text=m.text.replace('await Promise.all([...selected].map(async (record) => {', '''await Promise.all(selected.map(async ([index,reason]) => {
            const record=candidates[index];
            if (!isSafeToEvict(record)) return;''').replace('await closeRecord(record, reasons.get(record));','await closeRecord(record, reason);')


def background(m):
    m.between('const BACKGROUND_TURN_ADAPTERS =', 'export function externalTurnMessage', """
        export function supportsBackgroundTurns(adapterId) {
            return decide('delivery.supports',adapterId);
        }
    """)
    for name in ['readExternalTurn','externalTurnSyncState']:
        m.function(name, None)
    m.text += "\nexport {readExternalTurn,externalTurnSyncState} from '@host';\n"


def recovery(m):
    m.text="import {createTurnSync} from '@host';\n"+m.text.replace('externalTurnSyncState, supportsBackgroundTurns','supportsBackgroundTurns')
    m.text=m.text.replace('externalTurnSyncState(session.snapshotEvents())','scan(session.snapshotEvents(), session)').replace(
        'stopped = true; clearInterval(timer);','stopped = true; scan.clear(); clearInterval(timer);')
    m.between('const MAX_EXTERNAL_TURN_ATTEMPTS', '/** Wakes native', '')
    m.between('    const inspect = () =>', '    const unsubscribeNative =', indent_body("""
        const inspect = () => {
            const now = Date.now();
            for (const [id,last] of recoveredAt) {
                if (now - last >= policy.cooldown) recoveredAt.delete(id);
            }
            for (const session of native?.list?.() ?? []) void recover(session);
        };
    """,4))
    m.text=m.text.replace('    const pending = new Map();',"""    const pending = new Map();
    const scan = createTurnSync();
    const policy = decide('delivery.policy');
    const bound = (turn,driver) => registry.isBackgroundTurnBound(turn,driver);""")
    # Pin the originating driver across ensure(), without adding any private field
    # to the native turn object. Provider session IDs need not be globally unique.
    for old,new in [
        ("const key = (t) => JSON.stringify([t.sessionId,", "const key = (t,driver) => JSON.stringify([driver,t.sessionId,"),
        ("[id, turn] of pending", "[id, {turn,driver}] of pending"),
        ("registry.subscribeBackgroundTurns(turn =>", "registry.subscribeBackgroundTurns((turn,driver) =>"),
        ("const id = key(turn);", "const id = key(turn,driver);"),
        ("pending.set(id, turn);", "pending.set(id, {turn,driver});"),
        ("const k = key(reply);", "const k = key(reply,'zcode');"),
        ("pending.set(k, reply);", "pending.set(k, {turn:reply,driver:'zcode'});"),
    ]:
        if m.text.count(old)!=1:
            raise ValueError('Unexpected delivery hook: '+old)
        m.text=m.text.replace(old,new)
    m.between('                const binding = registry.getSession(turn.sessionId);','                    if (await native.ensure',indent_body("""
        try {
            if (!bound(turn,driver)) { pending.delete(id); continue; }
    """,16))
    m.text=m.text.replace('                registry.stageRecoveredBackgroundTurn(reply);',
        '                if (registry.stageRecoveredBackgroundTurn(reply)===false) continue;')
    # Recheck after the asynchronous native lock. Users can switch adapters mid-wait.
    m.text=m.text.replace('                    if (!native.enqueueExternalTurn(turn))',"""                    if (!bound(turn,driver)) { pending.delete(id); continue; }
                    if (!native.enqueueExternalTurn(turn))""")
    m.text=m.text.replace('queued.size > 4096','queued.size > policy.maxQueued').replace('< 15000','< policy.cooldown')
    m.text=m.text.replace('inspect(); }, 2000);','inspect(); }, policy.pollInterval);')
    m.between('                if (sync.delivered.has(identity)', '                // A failed/interrupted delivery', indent_body("""
        // First ask whether a unique reply could be retried. Only those
        // candidates need a substring search through this snapshot.
        const eligible=decide('delivery.retry',{delivered:sync.delivered.has(identity),pending:sync.pending.has(identity),
            suppressed:sync.suppressed.has(identity),duplicate:false,attempts:sync.attempts.get(identity)??0});
        if (!eligible || sync.texts.some(t=>t.includes(reply.text))) continue;
    """,16))


def reexport(name):
    def change(m):
        m.text = 'export {' + name + "} from '@host';\n"
    return change


def lazy_module(package, binding, *usages):
    # Keep synchronous upstream APIs synchronous on the pinned Desktop Node.
    # Do not cache failures or load optional features during global registration.
    def change(m):
        line = f"import {{ {binding} }} from '{package}';"
        if m.text.count(line) != 1:
            raise ValueError('Import changed: ' + line)
        m.text = m.text.replace(line, "import { createRequire as createFeatureRequire } from 'node:module';\n"
                                "const loadFeature = createFeatureRequire(import.meta.url);")
        for token in usages:
            if m.text.count(token) != 1:
                raise ValueError('Call site changed: ' + token)
            m.text = m.text.replace(token, f"loadFeature('{package}').{token}")
    return change


def relay(m):
    # Construct both WebRTC classes from one package instance on first use.
    lazy_module('werift', 'RTCCertificate, RTCDtlsTransport, RTCPeerConnection',
                'RTCDtlsTransport.SetupCertificate()')(m)
    line = '    return ({ iceServers, iceTransportPolicy }) => {'
    if m.text.count(line) != 1:
        raise ValueError('Unknown relay factory')
    m.text = m.text.replace(line, line + "\n        const { RTCCertificate, RTCPeerConnection } = loadFeature('werift');")


POLICIES = {
    ROOT + 'relay-tunnel-runtime.js': relay,
    ROOT + 'features/session-translation-protection.js': lazy_module('mdast-util-from-markdown', 'fromMarkdown', 'fromMarkdown(value)'),
    CLI + 'codex-file-citations.js': lazy_module('mdast-util-from-markdown', 'fromMarkdown', 'fromMarkdown(this.source)'),
    CLI + 'skill-filesystem.js': lazy_module('yaml', 'parseDocument', 'parseDocument(source)'),
    CLI + 'zcode-update.js': lazy_module('yaml', 'parse', "parse(Buffer.concat(chunks).toString('utf8'))"),
    ROOT + 'roles/store.js': roles,
    CLI + 'registry.js': registry,
    CLI + 'feature.js': feature,
    CLI + 'delegate-dispatch.js': child_dispatch,
    CLI + 'legacy-session-adapter.js': history,
    CLI + 'session-store.js': store,
    CLI + 'delegation-authorization.js': delegation,
    CLI + 'agent-plan.js': plan,
    CLI + 'native-subagent-model.js': reexport('resolveNativeSubagentModel'),
    CLI + 'magpie-quota-windows.js': reexport('collapseMagpieQuotaWindows'),
    CLI + 'background-turn.js': background,
    CLI + 'background-turn-delivery.js': recovery,
    ROOT + 'session-handle-eviction.js': eviction,
}


def adapt(path, source):
    if not path.startswith(ROOT) or not path.endswith('.js'):
        return source
    host = posixpath.relpath('lib/host.mjs',posixpath.dirname(path))
    text = source.decode()
    if path in POLICIES:
        module = Module(text)
        POLICIES[path](module)
        text = module.text.replace("'@host'", repr(host))
        if 'decide(' in text:
            text = 'import {decide} from ' + repr(host) + ';\n' + text
    text = text.replace("'../../shared/native-approval-modes.js'", repr(host))
    if source == text.encode():
        return source
    # The upstream map describes different lines. Keep maps for untouched files only.
    return ('// Local Harness Rust integration, 2026-12-22. GPL-3.0-or-later.\n'
            + re.sub(r'(?m)^//# sourceMappingURL=.*$', '', text)).encode()
