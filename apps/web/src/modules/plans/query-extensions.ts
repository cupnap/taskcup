import type {SearchColumnExtension} from '../query/extensions';

export default [
  {id:'targetStart', label:'plans.targetStart', date:'day'},
  {id:'targetEnd', label:'plans.targetEnd', date:'day'},
] satisfies readonly SearchColumnExtension[];
