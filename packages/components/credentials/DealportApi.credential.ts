import { INodeParams, INodeCredential } from '../src/Interface'

class DealportApi implements INodeCredential {
    label: string
    name: string
    version: number
    description: string
    inputs: INodeParams[]

    constructor() {
        this.label = 'Dealport API'
        this.name = 'dealportApi'
        this.version = 1.0
        this.description =
            'Create a Dealport workspace API key (dp_live_...) at <a target="_blank" href="https://app.dealport.com/connect?tab=keys">app.dealport.com/connect?tab=keys</a>. New accounts start with a $5.00 free USD balance.'
        this.inputs = [
            {
                label: 'Dealport API Key',
                name: 'dealportApiKey',
                type: 'password',
                placeholder: 'dp_live_...'
            },
            {
                label: 'Base URL',
                name: 'baseUrl',
                type: 'string',
                default: 'https://app.dealport.com',
                optional: true
            }
        ]
    }
}

module.exports = { credClass: DealportApi }
