declare module '@loomhq/record-sdk' {
  export function createInstance(options:{mode:'standard';publicAppId:string;config:{insertButtonText:string}}):Promise<{
    configureButton(options:{element:HTMLElement}):{on(event:'insert-click',handler:(video:{sharedUrl:string})=>void):void};
    status():{success:boolean};
    teardown():void;
  }>;
}

declare module '@loomhq/record-sdk/is-supported' {
  export function isSupported():Promise<{supported:boolean;error?:string}>;
}
