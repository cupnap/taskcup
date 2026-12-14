import type {IssueFieldExtension} from '../issues/Fields';
import {IssueGoals} from './IssueGoals';

export default [{id: 'goals', Component: IssueGoals}] satisfies IssueFieldExtension[];
