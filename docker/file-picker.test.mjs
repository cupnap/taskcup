import { RuleTester } from 'eslint';
import { describe, it } from 'node:test';
import { filePicker } from './file-picker.mjs';

RuleTester.describe=describe;
RuleTester.it=it;
new RuleTester({languageOptions:{parserOptions:{ecmaFeatures:{jsx:true}}}}).run('file-picker',filePicker,{
  valid:['<FilePicker label="Archive"/>','<Input type="url"/>','<input type={show ? "text" : "password"}/>'],
  invalid:['<input type="file"/>','<input type={"FILE"}/>','<Input type={`file`}/>']
    .map(code=>({code,errors:[{messageId:'shared'}]})),
});
