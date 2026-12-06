/** Bounded, process-local change cursor used by the authenticated SSE adapter. */
export class ReviewChangeFeed {
  constructor({ capacity = 512 } = {}) { this.capacity=capacity;this.cursor=0;this.events=[];this.listeners=new Set(); }
  subscribeChanges(listener) { this.listeners.add(listener);return()=>this.listeners.delete(listener); }
  #publish(event) {
    const value={cursor:++this.cursor,...event};
    this.events.push(value);
    if(this.events.length>this.capacity)this.events.shift();
    for(const listener of this.listeners){try{listener(value)}catch{}}
  }
  publishKernelChange({treeRevision,documentsChanged=[]}={}) {
    for(const item of documentsChanged)this.#publish({documentId:item.id,revision:item.revision,kinds:['document.changed'],...(item.deleted?{deleted:true}:{})});
    if(Number.isSafeInteger(treeRevision))this.#publish({type:'tree.changed',treeRevision});
  }
  getChangesAfter(cursor) {
    if(!Number.isSafeInteger(cursor)||cursor<0||cursor>this.cursor)return{reset:true,cursor:this.cursor,events:[]};
    const oldest=this.events[0]?.cursor??this.cursor+1;
    if(cursor<oldest-1)return{reset:true,cursor:this.cursor,events:[]};
    return{reset:false,cursor:this.cursor,events:this.events.filter(event=>event.cursor>cursor)};
  }
}
