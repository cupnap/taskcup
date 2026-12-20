import assert from 'node:assert/strict';
import {test} from 'node:test';
import {addressOnly,carriesSecret,withoutAddressDetails,withoutSecrets} from '../src/modules/peer-sync/source-url';

// Looks like a key: a word of capitals alone in `key` or `code` would be an identifier.
const secret='MARKER4f9K2x7Qw8Zt';
const signed=['access_token','token','id_token','refreshToken','auth_token','sig','Signature','X-Amz-Signature','X-Amz-Credential','X-Amz-Security-Token',
  'X-Goog-Signature','X-Goog-Credential','private_token','AWSAccessKeyId','GoogleAccessId','key','api_key','apiKey','Ocp-Apim-Subscription-Key','client_secret','password','pwd','jwt','code','auth'];

test('an address that carries access is recognised wherever the access sits',()=>{
  for (const name of signed) {
    for (const address of ['https://files.example/a.pdf?page=2&'+name+'='+secret,'https://files.example/a.pdf#'+name+'='+secret,
      'https://files.example/a.pdf?v=1;'+name+'='+secret,'https://files.example/#/open?'+name+'='+secret,
      'https://go.example/?to='+encodeURIComponent('https://files.example/a.pdf?'+name+'='+secret)]) {
      assert.ok(carriesSecret(address),address);
      assert.ok(!withoutSecrets('Scan '+address+' of May').includes(secret),address);
    }
  }
  for (const address of ['https://reader:'+secret+'@files.example/a.pdf','https://'+secret+'@files.example/a.pdf']) {
    assert.ok(carriesSecret(address),address);
    assert.equal(withoutSecrets('Scan '+address),'Scan https://files.example/a.pdf');
  }
});

const encoded=(text:string,layers:number):string=>layers?encodeURIComponent(encoded(text,layers-1)):text;

test('an encoded address or parameter inside another one is followed, and one wrapped too deep is taken for access',()=>{
  for (const name of signed) {
    const target='https://files.example/a.pdf?'+name+'='+secret;
    for (let layers=1;layers<=12;layers++) {
      for (const address of ['https://go.example/?redirect='+encoded(target,layers),'https://go.example/open/'+encoded(target,layers),
        'https://go.example/#next='+encoded(target,layers),'https://go.example/?state='+encoded(name+'='+secret,layers),
        'https://go.example/?state='+encoded(JSON.stringify({page:2,[name]:secret}),layers),
        'https://files.example/a.pdf?'+name.replace(/./gu,letter=>encoded('%'+letter.charCodeAt(0).toString(16),layers-1))+'='+secret]) {
        assert.ok(carriesSecret(address),layers+' '+address);
        assert.ok(!withoutSecrets('Scan '+address+' of May').includes(secret),address);
        assert.ok(!withoutAddressDetails('Scan '+address+' of May').includes(secret),address);
      }
    }
  }
  assert.ok(carriesSecret('https://go.example/?to='+encoded('https://reader:'+secret+'@files.example/',3)));
  assert.ok(!carriesSecret('https://go.example/?to='+encoded('https://files.example/plan?page=2',3)));
});

test('every spelling a browser opens is recognised and shortened',()=>{
  for (const [address,shown] of [['https:files.example/a.pdf?access_token='+secret,'https://files.example/a.pdf'],['https:/files.example/a.pdf?access_token='+secret,'https://files.example/a.pdf'],
    ['https:\\\\files.example\\a.pdf?access_token='+secret,'https://files.example/a.pdf'],['HTTPS:reader:'+secret+'@files.example/a.pdf','https://files.example/a.pdf'],
    ['https://files.example/a.pdf?acc\tess_token='+secret,'https://files.example/a.pdf'],["https://files.example/a.pdf?q=it's&token="+secret,'https://files.example/a.pdf'],
    ['https://files.example/a.pdf?q="x"&token='+secret,'https://files.example/a.pdf'],['https://files.example/a.pdf?q=a b&token='+secret,'https://files.example/a.pdf'],
    ['//files.example/a.pdf?token='+secret,'//files.example/a.pdf'],['files.example/a.pdf?token='+secret,'files.example/a.pdf']] as const) {
    assert.ok(carriesSecret(address),address);
    assert.equal(addressOnly(address),shown);
    assert.ok(!withoutAddressDetails(address).includes(secret),address);
    assert.ok(!withoutAddressDetails('Scan '+address+' of May').includes(secret),address);
    assert.ok(!withoutSecrets('Scan '+address+' of May').includes(secret),address);
  }
});

test('ordinary parameters of shared documents stay',()=>{
  for (const address of ['https://drive.google.com/file/d/1AbC/view?usp=sharing&resourcekey=0-x1Y2','https://docs.google.com/document/d/1AbC/edit?authuser=0#heading=h.1',
    'https://www.dropbox.com/scl/fi/ab12/plan.pdf?rlkey=k3y&dl=0','https://acme.example/board?projectKey=DOCK&country_code=BG&author=7&keyword=dock&signed=1&page=2',
    'https://github.com/acme/docks/pull/42#issuecomment-77','https://acme.example/encoded?text=%E0%A4%A',
    'https://docs.example/templates?minTokenCount=120','https://docs.example/board?tokenCount=3&passwordPolicy=strict&signatureRequired=1&secretSanta=2026&monkey=1&zipcode=9000',
    'https://docs.example/token/overview','https://docs.example/plan?filename=Token%20and%20sig.pdf','https://docs.example/a?token=','https://medium.com/@harbour/plan?share=100%25']) {
    assert.ok(!carriesSecret(address),address);
    assert.equal(withoutSecrets(address),address);
  }
});

test('a report names an address without the login, the parameters and the fragment',()=>{
  for (const [text,shown] of [['https://reader:'+secret+'@files.example:8443/a/b.pdf?x='+secret+'#'+secret,'https://files.example:8443/a/b.pdf'],
    ['Scan of HTTPS://files.example/a.pdf?x='+secret+', page 2','Scan of https://files.example/a.pdf, page 2'],
    ['notion://reader:'+secret+'@acme/runbook?x='+secret,'notion://acme/runbook'],['https://[broken?x='+secret,'https://[broken'],
    ['data:text/plain,'+secret,'data:'],['area:docks?','area:docks?'],['Budget 2026','Budget 2026']] as const)
    assert.equal(withoutAddressDetails(text),shown);
});

const nested=(target:string)=>'https://go.example/?u='+encodeURIComponent(target);
// Names real services use: the last word says what the value is.
const secretNames=['login_token','bot_token','webhook_token','client-token','app.token','verificationToken','magic_token','guest_token','password_reset_token',
  'jwt_token','otp_seed','otp_hash','incoming_email_token','webhook_secret','user_password','db_passwd','newPassword','hmac_signature','x-signature','api_secret','ACCESS_KEY','apikey','APIKEY',
  'my_api_key','x-goog-signature','x-amz-security-token','aws_credentials','user[password]','tokens[0][token]','access_token2','tempauth','sessionid','AWSAccessKeyId','feedKey','sas','st','token_value','password_hash','refresh-tokens'];
// Neither the length nor the digits of a value make it less secret under these names.
const plainNames=['basic_auth','http_auth','proxy_auth','secret_id','secrets','db_secrets','tokens','accessTokens','passwords','otp','user_otp','auth','secret','login_token'];
const secretAddresses=[...secretNames.map(name=>'https://files.example/d?'+name+'='+secret),
  'https://reader:'+secret+'@files.example/d/@user','https://reader:p&'+secret+'@files.example/d','https://reader:p;'+secret+'@files.example/d','https://reader:p%26'+secret+'@files.example/d','https://reader:p#'+secret+'@files.example/d',
  'https://reader:p/'+secret+'@files.example/d','https://reader:12/'+secret+'@files.example/d','https://reader:p?'+secret+'@files.example/d','ftp://reader:'+secret+'@files.example/d','postgres://reader:'+secret+'@db.example/stock',
  nested('https://reader:p;'+secret+'@files.example/d'),nested('https://reader:p&'+secret+'@files.example/d'),nested(nested('https://reader:p&'+secret+'@files.example/d')),
  nested('https://reader:p&amp;'+secret+'@files.example/d'),nested('https&#58;//reader:'+secret+'&#64;files.example/d'),nested('//reader:'+secret+'@files.example/d'),
  'https://go.example/r/https://reader:'+secret+'@files.example/d','https://go.example/r/https%3A%2F%2Freader%3Ap%3B'+secret+'%40files.example%2Fd','https://go.example/?u=https://reader:p&'+secret+'@files.example/d',
  'https://files.example/d?page=2&amp;token='+secret,'https://files.example/d;token='+secret,'https://files.example/d?to%6Ben%3D'+secret,'https://files.example/d#/view?access_token='+secret,
  nested('https://files.example/d?to\tken='+secret),nested('https://files.example/d?access\u0001_tok\r\nen='+secret),nested(nested('https://files.example/d?pass\tword='+secret)),
  'https://files.example/d?key='+secret,'https://files.example/d?code='+secret,'https://go.example/?filter=x%26token%3D'+secret];
const ordinaryAddresses=['https://drive.google.com/file/d/1AbC/view?usp=sharing&resourcekey=0-x1Y2z3A4b5C6d7E8f9','https://drive.google.com/open?id=1AbC&authuser=0','https://docs.google.com/document/d/1AbC/edit?tab=t.0#heading=h.abc',
  'https://docs.google.com/spreadsheets/d/1AbC/edit#gid=0','https://docs.google.com/spreadsheets/d/1AbC/edit?gid=0&range=A1','https://drive.google.com/drive/folders/1AbC?usp=drive_link',
  'https://www.dropbox.com/scl/fi/x/f.pdf?rlkey=a1b2c3d4e5f6g7h8i9&st=y&dl=0','https://www.dropbox.com/s/x/f.pdf?dl=0','https://www.figma.com/design/x/Name?node-id=0-1&t=x-1&p=f&m=dev','https://www.figma.com/file/x/Name?type=design&node-id=1%3A2',
  'https://acme.atlassian.net/browse/DEMO-42','https://acme.atlassian.net/browse/DEMO-42?focusedCommentId=1&page=com.atlassian.jira.plugin.system.issuetabpanels%3Acomment-tabpanel#comment-1',
  'https://acme.atlassian.net/issues/?jql='+encodeURIComponent('project=DEMO AND key=DEMO-42'),'https://acme.atlassian.net/issues/?jql='+encodeURIComponent('project = DEMO AND key in (DEMO-1)'),
  'https://acme.atlassian.net/issues/?jql=project=DEMO%20AND%20key=DEMO-42','https://jira.example/projects/DEMO/issues?key=DEMO-42','https://jira.example/secure/Dashboard.jspa?selectPageId=1',
  'https://files.s3.amazonaws.com/w/file.pdf?versionId=abc','https://files.s3.eu-west-1.amazonaws.com/f.pdf?response-content-type=application%2Fpdf','https://medium.com/@user/post',
  'https://web.archive.org/web/2020/https://medium.com/@user/post','https://www.npmjs.com/package/@scope/x','https://unpkg.com/react@18/umd.js','https://www.google.com/maps/@42.1,27.9,15z','https://github.com/a/b/pull/42/files#diff-1',
  'https://gitlab.com/a/b/-/issues?search=token%3D','https://x.example/?email=user@host.example','https://x.example/?q=100%25','https://x.example/?minTokenCount=1&author=me','https://miro.com/app/board/x=/?share_link_id=1',
  'https://www.youtube.com/watch?v=x&t=1','https://www.notion.so/a-1?pvs=4','https://errors.example/?code=404','https://x.example/?country_code=DE&state=open&project=DEMO','https://x.example/?key=menu','https://x.example/?code=SHOP-17',
  'https://x.example/?issueKey=DEMO-42&sort=key','https://x.example:8443/a/@user','http://localhost:3000/@user/plan','https://x.example/?u=https://y.example/plan?page=2','https://x.example/plan?signed=1&tokenCount=120&keyboard=1','https://x.example/a?next=/b?page=3',
  'http://wiki:8080/page?mail=a@b.example','http://wiki:8080/page?page=2&mail=a@b.example&cc=c@d.example','http://wiki:8080/page?mail=a%40b.example',nested('http://wiki:8080/page?mail=a@b.example')];

test('the last word of a parameter and the parsed login tell secret addresses from ordinary ones',()=>{
  assert.ok(secretAddresses.length>=40 && ordinaryAddresses.length>=40);
  assert.deepEqual(secretAddresses.filter(address=>!carriesSecret(address)),[],'missed');
  assert.deepEqual(ordinaryAddresses.filter(address=>carriesSecret(address)),[],'refused');
  for (const shown of [withoutSecrets,withoutAddressDetails])
    assert.deepEqual(secretAddresses.filter(address=>shown('Scan '+address+' of May').includes(secret)),[],'shown');
  assert.deepEqual(secretAddresses.filter(address=>addressOnly(address).includes(secret)),[],'named');
  for (const name of plainNames) for (const value of ['hunter2','correcthorsebattery','123456']) {
    assert.ok(carriesSecret('https://files.example/d?'+name+'='+value),name+'='+value);
    assert.equal(withoutSecrets('Open https://files.example/d?page=2&'+name+'='+value),'Open https://files.example/d');
  }
  for (const address of ordinaryAddresses) assert.equal(withoutSecrets('Open '+address),'Open '+address);
});

test('a title is read in time proportional to its length',()=>{
  const time=(text:string)=>{
    const started=performance.now();
    withoutSecrets(text);
    withoutAddressDetails(text);
    carriesSecret('https://x.example/?q='+text);
    carriesSecret('https://x.example/?q='+text+'@y.example');
    return performance.now()-started;
  };
  for (const part of ['a=','a.','//','x\n','%25','\\','"a":','[a','&amp;','https:','a:','key=','@',')','a&token=','https://a:b','https://a:8/?b=']) {
    time(part.repeat(2000));
    const short=Math.min(...[1,2,3].map(()=>time(part.repeat(20_000)))),long=Math.min(...[1,2,3].map(()=>time(part.repeat(80_000))));
    assert.ok(long<Math.max(short,10)*10,part+' '+Math.round(short)+' ms, four times longer '+Math.round(long)+' ms');
  }
});
