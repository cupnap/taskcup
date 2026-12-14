import {Injectable} from '@nestjs/common';
import {type Transaction} from '../../core';
import {insertServiceAccount} from '../tokens';

@Injectable()
export class AutomationAccount {
  async resolve(tx:Transaction) {
    await tx.client.query("SELECT pg_advisory_xact_lock(hashtextextended('automation.account',0))");
    const {rows:[saved]}=await tx.client.query<{user_id:string}>('SELECT user_id FROM automation_account');
    if (saved) return saved.user_id;
    const {id}=await insertServiceAccount(tx.client,'Taskcup Automation');
    await tx.client.query('INSERT INTO automation_account VALUES(true,$1)',[id]);
    return id;
  }
}
