import type {Dictionary} from '../../i18n';

export const referenceMessages={
  'kind.group':['Выбор группы','Group picker'],
  'kind.multigroup':['Выбор нескольких групп','Multiple groups'],
  'kind.parent':['Выбор родительской задачи','Parent work item picker'],
  'kind.sprint':['Выбор спринта','Sprint picker'],
  'mapping.parentId':['Родительская задача','Parent work item'],
  'mapping.sprint':['Спринт','Sprint'],
  'mapping.affectedServices':['Затронутые сервисы','Affected services'],
  affectedServicesHint:['Варианты берутся из компонентов проекта.','Choices come from the project’s components.'],
  referenceAccess:[
    'Для ответа на поле «{name}» нужно войти в Taskcup.',
    'Respondents must sign in to Taskcup to answer “{name}”.',
  ],
  searchReferences:['Поиск вариантов','Search choices'],
  referenceHint:['Введите название или ключ задачи и отметьте нужные варианты.','Search by name or issue key and select the choices you want to offer.'],
  referenceNameHint:['Введите часть названия и отметьте нужные варианты.','Enter part of a name and select the choices you want to offer.'],
  findReferences:['Загрузить ещё варианты','Load more choices'],
  noReferenceMatches:['Подходящих вариантов нет.','No matching choices.'],
} satisfies Dictionary;
