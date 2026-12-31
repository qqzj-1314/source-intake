import {digest} from './profile'
import {reviewStore} from './review-store'
import {preparationStore,type CaseData} from './prepare-store'
import type {CaseContext} from './case-context'
import type {Intake} from './intake'
import type {ReviewView} from './review-types'
import type {LocateContext} from './locator-types'

export const ownerOf=(c:CaseContext)=>digest(JSON.stringify([c.identity.profile.scope,c.caseKey]))

// A file manifest only identifies the source material. It cannot confer a business
// approval or turn a handoff into a development instruction. Older manifests must
// continue to validate against their actual historical decision, including expiry.
export async function sourceContext(session:Intake,c:CaseContext,known?:CaseData){
  const owner=ownerOf(c)
  const data=known??await preparationStore(session.home,owner).read()
  const choice=data.sourceSite?.material===c.material?data.sourceSite:undefined
  const hospital=c.info.hospital
  const site={hospital,campus:choice?.campus??'',version:choice?.version??''}
  const previous=choice?undefined:(await reviewStore(session.home,c.identity.profile.scope).versions(c.caseKey))[0]
  if(previous){
    const view=await session.actions.reviewGet({...c.handle}) as ReviewView
    const {draft,assessment}=view
    site.campus=draft.campus
    site.version=draft.version
    if(view.digest&&!view.stale&&view.material===c.material&&assessment.development.length&&
       (assessment.conclusion==='development'||assessment.conclusion==='partial')){
      const ids=new Set(assessment.development)
      const query=draft.handling?draft.scope:draft.clauses.filter(x=>ids.has(x.id)).map(x=>x.requirement).join('；').slice(0,3600)
      return {context:{digest:view.digest,site,development:assessment.development},query}
    }
  }
  const context:LocateContext={site,development:[],digest:digest(JSON.stringify([
    'source-only/v1',owner,c.material,site,choice?.serial,previous?.digest,
  ]))}
  return {context,query:c.info.title.slice(0,4000)}
}
