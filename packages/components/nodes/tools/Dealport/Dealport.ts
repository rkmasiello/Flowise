import { z } from 'zod'
import { StructuredTool, ToolParams } from '@langchain/core/tools'
import { ICommonObject, INode, INodeData, INodeParams } from '../../../src/Interface'
import { getBaseClasses, getCredentialData, getCredentialParam } from '../../../src/utils'

const DEFAULT_BASE_URL = 'https://app.dealport.com'
const VALID_BOROUGHS = new Set(['MN', 'BK', 'QN', 'BX', 'SI'])

const DealportInputSchema = z.object({
    action: z
        .enum(['preview_companies', 'search_companies', 'search_buildings', 'get_record', 'find_owner'])
        .default('preview_companies')
        .describe(
            'Dealport V4 operation: preview_companies ($0.00 market sizing count + 5 samples), search_companies ($0.01/company Record, $0.00 30-day repeat), search_buildings ($0.01/NYC building Record), get_record ($0.01 cited company UUID or 10-digit NYC BBL Record), or find_owner ($0.09 verified owner hit, $0.00 miss).'
        ),
    q: z.string().optional().describe('Company name prefix or NYC building address/owner filter'),
    state: z.string().optional().describe('Two-letter US state code for company queries, e.g. OH'),
    cities: z.array(z.string()).optional().describe('Cities within state'),
    counties: z.array(z.string()).optional().describe('Counties within state'),
    naics: z.array(z.string()).optional().describe('2-to-6 digit NAICS codes, e.g. ["238220"]'),
    domain: z.string().optional().describe('Company website domain, e.g. example.com'),
    min_revenue: z.number().optional().describe('Minimum annual revenue in USD'),
    max_revenue: z.number().optional().describe('Maximum annual revenue in USD'),
    min_employees: z.number().int().optional().describe('Minimum employee headcount'),
    max_employees: z.number().int().optional().describe('Maximum employee headcount'),
    independent: z.boolean().optional().describe('Only privately held independent companies'),
    licensed: z.boolean().optional().describe('Only companies holding an active state license'),
    owner_contact: z.boolean().optional().describe('Only companies with owner phone or email on file'),
    borough: z.string().optional().describe('NYC borough code for search_buildings: MN, BK, QN, BX, or SI'),
    min_units: z.number().int().optional().describe('Minimum unit count for search_buildings'),
    loan_due_by: z.number().int().optional().describe('Maximum ACRIS mortgage maturity year for search_buildings'),
    loan_holder: z.string().optional().describe('Mortgage holder category or lender filter for search_buildings'),
    signal: z.string().optional().describe('Optional building signal filter for search_buildings'),
    record_id: z.string().optional().describe('Dealport company UUID or 10-digit NYC BBL for get_record'),
    company_id: z.string().optional().describe('Dealport company UUID for find_owner'),
    person: z.string().optional().describe('Optional full name of a principal for find_owner'),
    limit: z.number().int().min(1).max(50).optional().describe('Maximum Records to return (1 to 50)'),
    cursor: z.string().optional().describe('Pagination cursor from a previous search response')
})

type DealportToolInput = z.infer<typeof DealportInputSchema>

interface DealportStructuredToolParams extends ToolParams {
    apiKey: string
    baseUrl?: string
    defaultLimit?: number
    allowedActions?: Set<string>
}

function buildCompanyFilters(input: DealportToolInput, defaultLimit?: number): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    if (input.q?.trim()) out.q = input.q.trim()
    if (input.state?.trim()) out.state = input.state.trim().toUpperCase()
    if (input.domain?.trim()) out.domain = input.domain.trim()
    for (const key of ['cities', 'counties', 'naics'] as const) {
        const arr = input[key]?.map((item: string) => item.trim()).filter(Boolean)
        if (arr && arr.length > 0) out[key] = arr
    }
    for (const key of ['min_revenue', 'max_revenue', 'min_employees', 'max_employees'] as const) {
        if (typeof input[key] === 'number') out[key] = input[key]
    }
    const resolvedLimit = input.limit ?? defaultLimit
    if (typeof resolvedLimit === 'number') out.limit = resolvedLimit
    if (input.cursor?.trim()) out.cursor = input.cursor.trim()
    for (const key of ['independent', 'licensed', 'owner_contact'] as const) {
        if (input[key] === true) out[key] = true
    }
    return out
}

function encodeCompanyQueryString(filters: Record<string, unknown>): string {
    const params = new URLSearchParams()
    for (const [key, val] of Object.entries(filters)) {
        if (val === true) {
            params.set(key, '1')
        } else if (Array.isArray(val)) {
            if (val.length > 0) params.set(key, val.join(','))
        } else if (val !== undefined && val !== null) {
            params.set(key, String(val))
        }
    }
    return params.toString()
}

export class DealportStructuredTool extends StructuredTool {
    name = 'dealport'
    description =
        'Query Dealport V4 cited US private company Records (28M+ companies), NYC commercial and multifamily building Records, free ($0.00) market sizing counts, and verified human owner contacts.'
    // @ts-ignore
    schema = DealportInputSchema

    private readonly apiKey: string
    private readonly baseUrl: string
    private readonly defaultLimit?: number
    private readonly allowedActions?: Set<string>

    constructor(params: DealportStructuredToolParams) {
        super(params)
        this.apiKey = params.apiKey.trim()
        this.baseUrl = (params.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
        this.defaultLimit = params.defaultLimit
        this.allowedActions = params.allowedActions
    }

    private async request(path: string, method: 'GET' | 'POST' = 'GET', body?: Record<string, unknown>): Promise<string> {
        if (!this.apiKey) {
            return 'Error: Dealport API key (dp_live_...) is required.'
        }
        const headers: Record<string, string> = {
            Authorization: `Bearer ${this.apiKey}`,
            Accept: 'application/json',
            'User-Agent': 'flowise-dealport-tool/1.0'
        }
        if (body !== undefined) {
            headers['Content-Type'] = 'application/json'
        }
        const response = await fetch(`${this.baseUrl}${path}`, {
            method,
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined
        })
        const text = await response.text()
        if (!response.ok) {
            return `Dealport API error (${response.status}): ${text.slice(0, 300)}`
        }
        return text || '{}'
    }

    // @ts-ignore
    protected async _call(input: DealportToolInput): Promise<string> {
        const action = input.action || 'preview_companies'
        if (this.allowedActions && !this.allowedActions.has(action)) {
            return `Error: Action '${action}' is not enabled on this Dealport tool node.`
        }

        if (action === 'preview_companies') {
            const filters = buildCompanyFilters(input)
            delete filters.cursor
            delete filters.limit
            return this.request('/api/v1/companies/preview', 'POST', filters)
        }

        if (action === 'search_companies') {
            const filters = buildCompanyFilters(input, this.defaultLimit)
            const qs = encodeCompanyQueryString(filters)
            return this.request(`/api/v1/companies${qs ? `?${qs}` : ''}`)
        }

        if (action === 'search_buildings') {
            const borough = input.borough?.trim().toUpperCase()
            if (!borough || !VALID_BOROUGHS.has(borough)) {
                return 'Error: borough is required for search_buildings (MN, BK, QN, BX, or SI).'
            }
            const params = new URLSearchParams({ borough })
            if (typeof input.min_units === 'number') params.set('min_units', String(input.min_units))
            if (input.q?.trim()) params.set('q', input.q.trim())
            if (typeof input.loan_due_by === 'number') params.set('loan_due_by', String(input.loan_due_by))
            if (input.loan_holder?.trim()) params.set('loan_holder', input.loan_holder.trim())
            if (input.signal?.trim()) params.set('signal', input.signal.trim())
            const limit = input.limit ?? this.defaultLimit
            if (typeof limit === 'number') params.set('limit', String(limit))
            if (input.cursor?.trim()) params.set('cursor', input.cursor.trim())
            return this.request(`/api/v1/buildings?${params.toString()}`)
        }

        if (action === 'get_record') {
            const cleaned = input.record_id?.trim() || ''
            if (!cleaned || cleaned.includes('/') || cleaned.includes('\\') || cleaned.includes('..')) {
                return 'Error: record_id must be a single company UUID or 10-digit NYC BBL.'
            }
            return this.request(`/api/v1/records/${encodeURIComponent(cleaned)}`)
        }

        if (action === 'find_owner') {
            const companyId = input.company_id?.trim() || ''
            if (!companyId) {
                return 'Error: company_id is required for find_owner.'
            }
            const body: Record<string, unknown> = { company_id: companyId }
            if (input.person?.trim()) body.person = input.person.trim()
            return this.request('/api/v1/owners', 'POST', body)
        }

        return `Error: Unsupported action '${String(action)}'.`
    }
}

class Dealport_Tools implements INode {
    label: string
    name: string
    version: number
    description: string
    type: string
    icon: string
    category: string
    baseClasses: string[]
    credential: INodeParams
    inputs: INodeParams[]

    constructor() {
        this.label = 'Dealport'
        this.name = 'dealport'
        this.version = 1.0
        this.type = 'Dealport'
        this.icon = 'dealport.svg'
        this.category = 'Tools'
        this.description =
            'Query Dealport V4 cited US private company Records (28M+ companies), NYC commercial buildings, free ($0.00) market sizing, and verified owner contacts'
        this.credential = {
            label: 'Connect Credential',
            name: 'credential',
            type: 'credential',
            credentialNames: ['dealportApi']
        }
        this.inputs = [
            {
                label: 'Default Limit',
                name: 'defaultLimit',
                type: 'number',
                default: 10,
                optional: true,
                additionalParams: true,
                description: 'Default maximum Records returned per search (1 to 50)'
            },
            {
                label: 'Allow Paid Owner Lookups',
                name: 'allowFindOwner',
                type: 'boolean',
                default: true,
                optional: true,
                additionalParams: true,
                description: 'Allow the agent to call find_owner ($0.09 per verified owner hit; $0.00 miss)'
            }
        ]
        this.baseClasses = [this.type, ...getBaseClasses(DealportStructuredTool)]
    }

    async init(nodeData: INodeData, _: string, options: ICommonObject): Promise<any> {
        const credentialData = await getCredentialData(nodeData.credential ?? '', options)
        const apiKey =
            getCredentialParam('dealportApiKey', credentialData, nodeData) ||
            process.env.DP_API_KEY ||
            process.env.DEALPORT_API_KEY ||
            ''
        const baseUrl = getCredentialParam('baseUrl', credentialData, nodeData, DEFAULT_BASE_URL)
        const rawLimit = nodeData.inputs?.defaultLimit
        const defaultLimit = rawLimit ? Number(rawLimit) : 10
        const allowFindOwner = nodeData.inputs?.allowFindOwner !== false
        const allowedActions = new Set(['preview_companies', 'search_companies', 'search_buildings', 'get_record'])
        if (allowFindOwner) {
            allowedActions.add('find_owner')
        }

        return new DealportStructuredTool({
            apiKey,
            baseUrl,
            defaultLimit: Number.isFinite(defaultLimit) ? defaultLimit : 10,
            allowedActions
        })
    }
}

module.exports = { nodeClass: Dealport_Tools }
