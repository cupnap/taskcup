import {expect,signIn,test} from './fixtures';
import {captureScreen} from './screen-audit';

test('a member finds the assistant setup from the token page',async ({page,baseURL,administrator})=>{
  await signIn(page.request,administrator,baseURL!);
  await page.goto('/profile/tokens');
  await page.getByRole('link',{name:'Подключение ИИ-помощника'}).click();
  await expect(page.getByRole('heading',{name:'Подключение ИИ-помощника',exact:true})).toBeVisible();
  const clients=page.getByRole('group',{name:'ИИ-помощник'});
  await expect(clients.getByRole('button',{name:'Claude',exact:true})).toHaveAttribute('aria-pressed','true');
  await captureScreen(page,'mcp','assistant-claude');
  await clients.getByRole('button',{name:'Codex',exact:true}).click();
  await expect(page.getByText(/^codex mcp add taskcup --url http.+\/mcp$/)).toBeVisible();
  await clients.getByRole('button',{name:'Claude Code',exact:true}).click();
  await expect(page.getByText('claude mcp login taskcup')).toBeVisible();
  await expect(page.getByRole('link',{name:'Открыть настройки MCP-сервера'})).toHaveCount(0);
  await captureScreen(page,'mcp','assistant-claude-code');
});
