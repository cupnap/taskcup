export function aiDraftFixtureReply(instructions,request) {
  if (instructions.includes('automation rule draft')) return JSON.stringify({
    name:'Проверить новую накладную',enabled:true,trigger:{kind:'events',events:['issue.created']},
    steps:[{kind:'comment',body:'Сверьте данные накладной перед приёмкой.'}],
  });
  if (instructions.includes('backlog work items')) return JSON.stringify([
    {kind:'epic',title:'Учёт поставок',description:'Обновить регламент складского учёта.'},
    {kind:'story',title:'Проверить перемещение тары',description:'Сверить накладные и остатки.',epicIndex:0},
    {kind:'story',title:'Согласовать приёмку',description:'Составить памятку на рейс.',epicIndex:0},
  ]);
  if (instructions.includes('project insights')) {
    const prompt=JSON.parse(request??'{}').source?.request;
    if (instructions.includes('dashboard gadget')) return JSON.stringify({
      text:'Предложен график для дашборда.',
      groupBy:'status',title:'Нагрузка по статусам',
      widget:{kind:'distribution',field:'status',chart:'bar'},
      filters:prompt?.includes('последнюю неделю')?[{kind:'lastDays',field:'created',days:7}]:[],
    });
    if (prompt?.includes('Накладные по исполнителям')) return JSON.stringify({
      text:'График показывает задачи по исполнителям за выбранный период.',
      groupBy:'assignee',title:'Накладные по исполнителям',
      filters:[
        {kind:'text',text:'накладная'},
        {kind:'lastDays',field:'created',days:7},
      ],
    });
    return JSON.stringify({
      text:'Проверьте распределение задач и согласуйте приоритеты.',groupBy:'status',title:'Распределение задач по статусам',
    });
  }
}
