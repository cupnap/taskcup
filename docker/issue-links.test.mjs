import {RuleTester} from 'eslint';
import {describe, it} from 'node:test';
import {parser} from 'typescript-eslint';
import {issueLinks} from './issue-links.mjs';

RuleTester.describe = describe;
RuleTester.it = it;

const filename = 'issue-links.fixture.tsx';
new RuleTester({languageOptions: {parser, parserOptions: {ecmaFeatures: {jsx: true}}}}).run('issue-links', issueLinks, {
  valid: [
    '<Link to={issuePage(issue.key)} />',
    '<a href={issuePage(issue.key) + "#comment-example"} />',
    'go(issuePage(issue.key))',
    'const path = issuePath(issue.key) + "/comments";',
    'const search = "/issues/search";',
    'const proof = projectPath(projectId) + "/issues/captcha";',
    'const tab = `${projectPath(projectId)}/issues/${state}`;',
    'import {issuePage} from "../issues/api";',
  ].map(code => ({code, filename})),
  invalid: [
    '<Link to={issuePath(issue.key) + "#comment-example"} />',
    '<Link to={issuePath(issue.key)} />',
    '<a href={`${issuePath(issue.key)}#comment-example`} />',
  ].map(code => ({code, filename, errors: [{messageId: 'page'}]})).concat([
    'const link = "/issues/" + issue.key;',
    'const link = `/issues/${issue.key}`;',
    'const link = "/browse/" + issue.key;',
    'const link = "/issues/SHIP-12";',
    'const link = "/api/issues/SHIP-12/comments";',
  ].map(code => ({code, filename, errors: [{messageId: 'manual'}]}))),
});
