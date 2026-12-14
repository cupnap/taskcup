import {actionNames,actionSpecs,fields,scopes,triggerNames,triggerSpecs,type FieldName} from '../../connector-tools/contract.ts';

const ruby=(value:string)=>'"'+value.replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('#{','\\#{')+'"';
const input=(name:FieldName,required:boolean)=>`{ name: ${ruby(name)}, label: ${ruby(fields[name].label)}, type: ${ruby(fields[name].type)}, optional: ${!required} }`;
const issueFields='[{ name: "id" }, { name: "key" }, { name: "projectId" }, { name: "title" }, { name: "description" }, { name: "descriptionVersion", type: "integer" }]';
const hookOutputFields=`[{ name: 'id' }, { name: 'event' }, { name: 'time', type: 'date_time' },
        { name: 'objects', type: 'array', of: 'object', properties: [
          { name: 'kind' }, { name: 'id' }, { name: 'projectId' }, { name: 'key' }, { name: 'operation' },
          { name: 'fields', type: 'object', properties: [{ name: 'title' }, { name: 'description' }, { name: 'statusId' }] },
          { name: 'comment', type: 'object', properties: [{ name: 'id' }, { name: 'body' }] },
          { name: 'changes', type: 'array', of: 'object', properties: [{ name: 'field' }] }
        ] }]`;

export function workatoDefinition() {
  const actions=actionNames.map(name=>{
    const spec=actionSpecs[name];
    const required:readonly FieldName[]=spec.required;
    const names=[...spec.required,...spec.optional];
    const values=names.filter(key=>key!=='projectId' && key!=='issueKey');
    const path=spec.path.replace('{projectId}',"#{input['projectId'].encode_url}").replace('{issueKey}',"#{input['issueKey'].encode_url}");
    const body=values.length?`, input.slice(${values.map(ruby).join(', ')}).compact`:'';
    const output=name==='searchIssues'?`[{ name: 'items', type: 'array', of: 'object', properties: ${issueFields} }, { name: 'nextCursor' }]`
      :name==='addComment'?`[{ name: 'id' }, { name: 'body' }]`:issueFields;
    return `    ${name}: {
      title: ${ruby(spec.label)}, description: ${ruby(spec.description)},
      input_fields: lambda do
        [${names.map(key=>input(key,required.includes(key))).join(', ')}]
      end,
      execute: lambda do |_connection, input|
        ${spec.method.toLowerCase()}("${path}"${body}).ignore_redirection
      end,
      output_fields: lambda do
        ${output}
      end
    }`;
  });
  const triggers=triggerNames.map(name=>{
    const spec=triggerSpecs[name];
    return `    ${name}: {
      title: ${ruby(spec.label)}, description: ${ruby('Run on a Taskcup project event.')},
      input_fields: lambda do
        [${input('projectId',true)}]
      end,
      webhook_payload_type: 'raw',
      webhook_subscribe: lambda do |url, _connection, input, _recipe_id|
        path = "/api/oauth/projects/#{input['projectId'].encode_url}/webhooks"
        hook = post(path, url: url, events: [${ruby(spec.event)}], autoRenew: true${'filter' in spec?', trigger: '+ruby(spec.filter):''}).ignore_redirection
        { 'path' => "#{path}/#{hook['id'].encode_url}", 'key' => hook['secret'] }
      end,
      webhook_unsubscribe: lambda do |hook, _connection|
        delete(hook['path']).ignore_redirection
      end,
      webhook_refresh: lambda do |hook|
        refreshed = post("#{hook['path']}/refresh", autoRenew: true).ignore_redirection
        [hook, refreshed['expiresAt'].to_time - 1.day]
      end,
      webhook_notification: lambda do |_input, payload, _input_schema, _output_schema, headers, _params, _connection, hook|
        signature = headers['X-Taskcup-Signature'] || headers['x-taskcup-signature']
        if signature.present? && hook['key'].present?
          parts = signature.split(',')
          timestamp = parts.first.to_s.match(/\\At=(\\d{1,12})\\z/)
          if timestamp && (now.to_i - timestamp[1].to_i).abs <= 300
            expected = "v1=#{"#{timestamp[1]}.#{payload}".hmac_sha256(hook['key']).encode_hex}"
            if parts.drop(1).include?(expected)
              parsed = workato.parse_json(payload)
              parsed if parsed['version'] == 1 && parsed['event'] == ${ruby(spec.event)}
            end
          end
        end
      end,
      dedup: lambda do |record|
        record['id']
      end,
      output_fields: lambda do
        ${hookOutputFields}
      end
    }`;
  });

  return `{
  title: 'Taskcup',
  methods: {
    taskcup_origin: lambda do |connection|
      origin = connection['origin'].sub(%r{/$}, '')
      error('Provide a Taskcup HTTPS origin') unless origin.match?(/\\Ahttps:\\/\\/[a-z0-9.-]+(?::[0-9]+)?\\z/i)
      origin
    end
  },
  connection: {
    fields: [
      { name: 'origin', label: 'Taskcup HTTPS origin', optional: false },
      { name: 'client_id', label: 'Client ID', optional: false },
      { name: 'client_secret', label: 'Client secret', control_type: 'password', optional: false }
    ],
    base_uri: lambda { |connection| call('taskcup_origin', connection) },
    authorization: {
      type: 'oauth2',
      client_id: lambda { |connection| connection['client_id'] },
      client_secret: lambda { |connection| connection['client_secret'] },
      pkce: lambda do |verifier, challenge|
        { verifier: verifier, challenge: challenge, challenge_method: 'S256' }
      end,
      authorization_url: lambda do |connection|
        scope = ${ruby(scopes.join(' '))}.encode_url
        "#{call('taskcup_origin', connection)}/api/oauth/authorize?response_type=code&scope=#{scope}"
      end,
      acquire: lambda do |connection, code, redirect_uri, verifier|
        token = post("#{call('taskcup_origin', connection)}/api/oauth/token",
          client_id: connection['client_id'], client_secret: connection['client_secret'],
          grant_type: 'authorization_code', code: code, redirect_uri: redirect_uri, code_verifier: verifier
        ).request_format_www_form_urlencoded.ignore_redirection
        [{ access_token: token['access_token'], refresh_token: token['refresh_token'] }, nil, nil]
      end,
      refresh: lambda do |connection, refresh_token|
        token = post("#{call('taskcup_origin', connection)}/api/oauth/token",
          client_id: connection['client_id'], client_secret: connection['client_secret'],
          grant_type: 'refresh_token', refresh_token: refresh_token
        ).request_format_www_form_urlencoded.ignore_redirection
        { access_token: token['access_token'], refresh_token: token['refresh_token'] }
      end,
      refresh_on: [401],
      apply: lambda { |_connection, token| headers('Authorization': "Bearer #{token}") }
    }
  },
  test: lambda { |_connection| get('/api/projects', limit: 1).ignore_redirection },
  actions: {
${actions.join(',\n')}
  },
  triggers: {
${triggers.join(',\n')}
  }
}
`;
}
